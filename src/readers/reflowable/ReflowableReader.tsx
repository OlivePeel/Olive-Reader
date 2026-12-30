import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { Bookmark, ChevronLeft, ChevronRight, Info, X } from "lucide-react";
import type { AppSettings, BookListItem, BookmarkDto } from "../../types/olive";
import {
  getShortcutBinding,
  isModalOverlayOpen,
  matchesAnyMouseShortcut,
  matchesAnyShortcut,
} from "../../lib/ipc";
import { formatCssFontFamily } from "../../lib/customFonts";
import {
  buildPageMapCacheKey,
  calculateSpreadMetrics,
  calculateSpreadTranslateX,
  calculateWeightedBookProgressPercent,
  computeExactBookPageInfo,
  createCharRangeForOffset,
  createCharRangeForSpan,
  estimateCharOffsetForSpread,
  estimateSpreadForCharOffset,
  findFirstCharOffsetForSpread,
  formatAnchor,
  loadCachedPageMap,
  measureCharOffsetSpreadIndex,
  measureRangeCharOffsets,
  measureRenderedColumns,
  measureTargetSpreadIndex,
  parseAnchor,
  resolvePageTargetFromFraction,
  saveCachedPageMap,
  type SpreadMetrics,
} from "./paginator";
import {
  clampRangeToVisibleSpread,
  extractRangeOverlayRects,
  formatBookmarkExcerpt,
  resolveTextRangeAtPoint,
  type BookmarkPickUnit,
  type OverlayRect,
} from "./textBookmark";
import {
  sanitizeBookHtml,
  type FootnoteContent,
} from "./sanitizer";
import "./reflowable.css";

// =========================================================================
// Public Backend DTOs & IPC Helpers
// =========================================================================

export interface ReflowableDocumentMetadata {
  title: string;
  author: string | null;
  series: string | null;
  volumeNumber: number | null;
  description: string | null;
  language: string | null;
  pageCount: number | null;
  readingDirection: string | null;
}

export interface ReflowableChapterSummary {
  index: number;
  id: string;
  title: string;
  href: string;
  mediaType: string;
  charWeight?: number;
}

export interface ReflowableTocItem {
  id: string;
  label: string;
  href: string;
  depth: number;
}

export interface ReflowableBookManifest {
  bookId: number;
  format: string;
  metadata: ReflowableDocumentMetadata;
  chapters: ReflowableChapterSummary[];
  toc: ReflowableTocItem[];
  coverHref: string | null;
  initialAnchor: string | null;
  progressPercent: number;
}

export interface ReflowableChapterPayload {
  bookId: number;
  chapterIndex: number;
  chapterCount: number;
  title: string;
  href: string;
  basePath: string;
  html: string;
}

export interface ReflowableResourcePayload {
  mimeType: string;
  dataBase64: string;
}

export interface BookSearchHit {
  chapterIndex: number;
  chapterTitle: string;
  matchIndex: number;
  snippet: string;
  anchor: string;
}

export interface ReflowableProgressEvent {
  bookId: number;
  chapterIndex: number;
  chapterCount: number;
  chapterTitle: string;
  spreadIndex: number;
  totalSpreads: number;
  progressPercent: number;
  anchor: string;
  currentPage?: number;
  totalPages?: number;
}

export interface ReflowableChapterHtmlItem {
  chapterIndex: number;
  href: string;
  html: string;
}

export interface ReflowableBookmarkPick {
  anchor: string;
  excerpt: string | null;
  locationLabel: string;
}

export interface ReflowableReaderProps {
  book: BookListItem;
  settings: AppSettings;
  targetAnchor?: string | null;
  targetHref?: string | null;
  highlightQuery?: string | null;
  bookmarks?: BookmarkDto[];
  isPickingBookmark?: boolean;
  flashBookmarkRequest?: { anchor: string; seq: number } | null;
  onBookmarkPicked?: (pick: ReflowableBookmarkPick) => void;
  onCancelBookmarkPick?: () => void;
  onProgressChange?: (progress: ReflowableProgressEvent) => void;
  onTocLoaded?: (
    toc: ReflowableTocItem[],
    chapters: ReflowableChapterSummary[]
  ) => void;
}

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function openReflowableBook(
  bookId: number
): Promise<ReflowableBookManifest> {
  if (!isTauriRuntime()) {
    return buildPreviewManifest(bookId);
  }
  return invoke<ReflowableBookManifest>("open_reflowable_book", { bookId });
}

export async function getReflowableChapter(
  bookId: number,
  chapterIndex: number
): Promise<ReflowableChapterPayload> {
  if (!isTauriRuntime()) {
    return buildPreviewChapter(bookId, chapterIndex);
  }
  return invoke<ReflowableChapterPayload>("get_reflowable_chapter", {
    bookId,
    chapterIndex,
  });
}

export async function getAllReflowableChapters(
  bookId: number
): Promise<ReflowableChapterHtmlItem[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<ReflowableChapterHtmlItem[]>("get_all_reflowable_chapters", {
    bookId,
  });
}

export async function readReflowableResourceBase64(
  bookId: number,
  resourcePath: string
): Promise<ReflowableResourcePayload> {
  return invoke<ReflowableResourcePayload>("read_reflowable_resource_base64", {
    bookId,
    resourcePath,
  });
}

export async function searchReflowableBook(
  bookId: number,
  query: string,
  maxResults = 200
): Promise<BookSearchHit[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<BookSearchHit[]>("search_reflowable_book", {
    bookId,
    query,
    maxResults,
  });
}

function buildPreviewManifest(bookId: number): ReflowableBookManifest {
  return {
    bookId,
    format: "epub",
    metadata: {
      title: "Study Desk Preview Volume",
      author: "OliveReader",
      series: null,
      volumeNumber: null,
      description: "Browser preview fallback when running outside Tauri.",
      language: "en",
      pageCount: 1,
      readingDirection: "ltr",
    },
    chapters: [
      {
        index: 0,
        id: "preview-ch-0",
        title: "Chapter I — Open-Book Spread",
        href: "chapters/ch01.xhtml",
        mediaType: "application/xhtml+xml",
      },
    ],
    toc: [
      {
        id: "preview-toc-0",
        label: "Chapter I — Open-Book Spread",
        href: "chapters/ch01.xhtml",
        depth: 0,
      },
    ],
    coverHref: null,
    initialAnchor: null,
    progressPercent: 0,
  };
}

function buildPreviewChapter(
  bookId: number,
  chapterIndex: number
): ReflowableChapterPayload {
  return {
    bookId,
    chapterIndex,
    chapterCount: 1,
    title: "Chapter I — Open-Book Spread",
    href: "chapters/ch01.xhtml",
    basePath: "chapters",
    html: `<section><h1>Chapter I — Open-Book Spread</h1><p>This volume renders inside Tauri using the pure-Rust EPUB, TXT, and Markdown engine.<sup class="fn"><a epub:type="noteref" href="#fn-preview">1</a></sup></p><aside id="fn-preview" epub:type="footnote"><p>Footnotes open as crisp inline overlays without disturbing your reading spread.</p></aside></section>`,
  };
}

// =========================================================================
// Internal Types & Helpers
// =========================================================================

interface ActiveFootnotePopup {
  id: string;
  label: string;
  html: string;
  top: number;
  left: number;
}

type PendingPosition =
  | { kind: "start" }
  | { kind: "end" }
  | { kind: "spread"; index: number }
  | { kind: "fraction"; fraction: number }
  | {
      kind: "charOffset";
      offset: number;
      spreadHint?: { index: number; totalSpreads: number };
    }
  | { kind: "fragment"; id: string };

function normalizeHrefPath(href: string): { path: string; fragment: string | null } {
  const hashIdx = href.indexOf("#");
  const rawPath = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
  const fragment = hashIdx >= 0 ? href.slice(hashIdx + 1).trim() || null : null;
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    decoded = rawPath;
  }
  return {
    path: decoded.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase(),
    fragment,
  };
}

function escapeSelectorId(id: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(id);
  }
  return id.replace(/([^\w-])/g, "\\$1");
}

function applySearchHighlights(root: HTMLElement, query: string | null | undefined): void {
  // Remove previous marks cleanly before applying new ones.
  const existing = root.querySelectorAll("mark.olive-search-mark");
  for (const mark of Array.from(existing)) {
    const parent = mark.parentNode;
    if (!parent) continue;
    parent.replaceChild(document.createTextNode(mark.textContent ?? ""), mark);
    parent.normalize();
  }

  const trimmed = (query ?? "").trim();
  if (trimmed.length < 2) return;

  const needle = trimmed.toLowerCase();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  let current = walker.nextNode() as Text | null;
  while (current) {
    if (
      current.textContent &&
      current.textContent.toLowerCase().includes(needle) &&
      !current.parentElement?.closest("aside[data-olive-aside-footnote='true']")
    ) {
      textNodes.push(current);
    }
    current = walker.nextNode() as Text | null;
  }

  let matchCount = 0;
  const maxMarks = 80;

  for (const textNode of textNodes) {
    if (matchCount >= maxMarks) break;
    const raw = textNode.textContent ?? "";
    const lower = raw.toLowerCase();
    let idx = lower.indexOf(needle);
    if (idx < 0) continue;

    const frag = document.createDocumentFragment();
    let cursor = 0;
    while (idx >= 0 && matchCount < maxMarks) {
      if (idx > cursor) {
        frag.appendChild(document.createTextNode(raw.slice(cursor, idx)));
      }
      const mark = document.createElement("mark");
      mark.className = "olive-search-mark";
      mark.textContent = raw.slice(idx, idx + trimmed.length);
      frag.appendChild(mark);
      matchCount += 1;
      cursor = idx + trimmed.length;
      idx = lower.indexOf(needle, cursor);
    }
    if (cursor < raw.length) {
      frag.appendChild(document.createTextNode(raw.slice(cursor)));
    }
    textNode.parentNode?.replaceChild(frag, textNode);
  }
}

// =========================================================================
// Main Component
// =========================================================================

export function ReflowableReader({
  book,
  settings,
  targetAnchor,
  targetHref,
  highlightQuery,
  bookmarks,
  isPickingBookmark,
  flashBookmarkRequest,
  onBookmarkPicked,
  onCancelBookmarkPick,
  onProgressChange,
  onTocLoaded,
}: ReflowableReaderProps) {
  const [manifest, setManifest] = useState<ReflowableBookManifest | null>(null);
  const [chapterIndex, setChapterIndex] = useState(0);
  const [chapterPayload, setChapterPayload] = useState<ReflowableChapterPayload | null>(null);
  const [loadingManifest, setLoadingManifest] = useState(true);
  const [loadingChapter, setLoadingChapter] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [scrollFraction, setScrollFraction] = useState(0);

  const requestedLayout = settings.bookLayout;

  // Stage container measurement for exact CSS multi-column math.
  const [stageSlotEl, setStageSlotEl] = useState<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const columnsRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 980,
    height: 620,
  });

  const [spreadIndex, setSpreadIndex] = useState(0);
  const [totalSpreads, setTotalSpreads] = useState(1);
  const [liveMeasure, setLiveMeasure] = useState<{
    chapterIndex: number;
    columns: number;
    cacheKey: string | null;
  }>({
    chapterIndex: -1,
    columns: 1,
    cacheKey: null,
  });
  const [chapterPageMap, setChapterPageMap] = useState<{
    cacheKey: string;
    counts: number[];
  } | null>(null);
  const [scrubFraction, setScrubFraction] = useState<number | null>(null);
  const [isDraggingScrub, setIsDraggingScrub] = useState(false);
  const [footnotePopup, setFootnotePopup] = useState<ActiveFootnotePopup | null>(null);
  const [positionVersion, setPositionVersion] = useState(0);
  const [isContentRevealed, setIsContentRevealed] = useState(false);
  const [suppressTransformTransition, setSuppressTransformTransition] = useState(true);
  const [pickUnit, setPickUnit] = useState<BookmarkPickUnit>("sentence");
  const [hoverRects, setHoverRects] = useState<OverlayRect[]>([]);
  const [savedBookmarkMarkers, setSavedBookmarkMarkers] = useState<
    Array<{
      id: number;
      anchor: string;
      rects: OverlayRect[];
      firstRect: OverlayRect | null;
    }>
  >([]);
  const [flashingAnchor, setFlashingAnchor] = useState<string | null>(null);
  const isPickingBookmarkRef = useRef(Boolean(isPickingBookmark));
  isPickingBookmarkRef.current = Boolean(isPickingBookmark);
  const pickPointerDownRef = useRef<{ x: number; y: number } | null>(null);
  const lastFlashedSeqRef = useRef<number>(-1);

  // Caches scoped to current book.
  const progressTrackRef = useRef<HTMLDivElement | null>(null);
  const initialLoadRef = useRef(true);
  const chapterCacheRef = useRef<Map<number, ReflowableChapterPayload>>(new Map());
  const dataUriCacheRef = useRef<Map<string, string>>(new Map());
  const allChaptersHtmlRef = useRef<{ bookId: number; items: ReflowableChapterHtmlItem[] } | null>(null);
  const pendingPositionRef = useRef<PendingPosition | null>({ kind: "start" });
  const currentCharOffsetRef = useRef<number>(0);
  const currentScrollFractionRef = useRef<number>(0);
  const lastAppliedTargetAnchorRef = useRef<string | null>(null);
  const lastAppliedTargetHrefRef = useRef<string | null>(null);
  const prevRequestedLayoutRef = useRef(requestedLayout);
  const activeBookIdRef = useRef<number>(book.id);
  activeBookIdRef.current = book.id;
  const footnotePopupRef = useRef<ActiveFootnotePopup | null>(null);
  footnotePopupRef.current = footnotePopup;
  const footnoteReqIdRef = useRef<number>(0);
  const jumpRafRef = useRef<{ raf1: number; raf2: number }>({ raf1: 0, raf2: 0 });
  const spreadIndexRef = useRef<number>(0);
  spreadIndexRef.current = spreadIndex;

  const measureStageSlot = useCallback((el: HTMLDivElement) => {
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const nextW = Math.floor(rect.width);
      const nextH = Math.floor(rect.height);
      setStageSize((prev) => {
        if (prev.width === nextW && prev.height === nextH) {
          return prev;
        }
        return { width: nextW, height: nextH };
      });
    }
  }, []);

  // Measure reading viewport slot via ResizeObserver + window resize fallback.
  useLayoutEffect(() => {
    if (!stageSlotEl) return;

    measureStageSlot(stageSlotEl);

    let rafId = 0;
    const scheduleMeasure = () => {
      measureStageSlot(stageSlotEl);
      if (rafId) {
        cancelAnimationFrame(rafId);
      }
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        measureStageSlot(stageSlotEl);
      });
    };

    const observer = new ResizeObserver(() => measureStageSlot(stageSlotEl));
    observer.observe(stageSlotEl);
    window.addEventListener("resize", scheduleMeasure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", scheduleMeasure);
      if (rafId) {
        cancelAnimationFrame(rafId);
      }
    };
  }, [stageSlotEl, measureStageSlot]);

  const metrics: SpreadMetrics = useMemo(
    () => calculateSpreadMetrics(requestedLayout, stageSize.width, stageSize.height),
    [requestedLayout, stageSize.height, stageSize.width]
  );

  // Build stable portable cache key for exact rendered page counts.
  const pageMapCacheKey = useMemo(() => {
    if (!manifest || metrics.effectiveLayout === "scroll") return null;
    return buildPageMapCacheKey(
      manifest.bookId,
      metrics.effectiveLayout,
      metrics,
      settings.fontFamily,
      settings.fontSize,
      settings.lineHeight
    );
  }, [
    manifest,
    metrics,
    settings.fontFamily,
    settings.fontSize,
    settings.lineHeight,
  ]);

  const chapterPageCounts = useMemo(
    () =>
      chapterPageMap && pageMapCacheKey && chapterPageMap.cacheKey === pageMapCacheKey
        ? chapterPageMap.counts
        : null,
    [chapterPageMap, pageMapCacheKey]
  );

  // Synchronously re-measure reading slot after layout class changes on `.reflow-book-sheet`
  // so switching Spread -> Single -> Spread never gets trapped by Single's 720px max-width.
  useLayoutEffect(() => {
    if (prevRequestedLayoutRef.current !== requestedLayout) {
      prevRequestedLayoutRef.current = requestedLayout;
      setSuppressTransformTransition(true);
      if (chapterPayload) {
        pendingPositionRef.current =
          requestedLayout === "scroll"
            ? { kind: "fraction", fraction: currentScrollFractionRef.current }
            : {
                kind: "charOffset",
                offset: currentCharOffsetRef.current,
              };
      }
    }

    if (stageSlotEl) {
      measureStageSlot(stageSlotEl);
    }
    // Only re-measure synchronously when the requested layout or slot node changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedLayout, stageSlotEl, measureStageSlot]);

  // Load book manifest whenever `book.id` changes.
  useEffect(() => {
    let cancelled = false;
    chapterCacheRef.current.clear();
    dataUriCacheRef.current.clear();
    allChaptersHtmlRef.current = null;
    lastAppliedTargetAnchorRef.current = null;
    lastAppliedTargetHrefRef.current = null;
    footnoteReqIdRef.current += 1;
    setChapterPageMap(null);
    setLiveMeasure({ chapterIndex: -1, columns: 1, cacheKey: null });
    setFootnotePopup(null);
    setErrorMsg(null);
    initialLoadRef.current = true;
    setIsContentRevealed(false);
    setSuppressTransformTransition(true);
    setLoadingManifest(true);
    setManifest(null);
    setChapterPayload(null);
    currentScrollFractionRef.current = 0;

    openReflowableBook(book.id)
      .then((loaded) => {
        if (cancelled) return;
        setManifest(loaded);
        onTocLoaded?.(loaded.toc, loaded.chapters);

        const parsed = parseAnchor(targetAnchor ?? loaded.initialAnchor);
        if (parsed && loaded.chapters.length > 0) {
          const clampedChapter = Math.min(
            Math.max(0, parsed.chapterIndex),
            loaded.chapters.length - 1
          );
          pendingPositionRef.current = {
            kind: "charOffset",
            offset: parsed.charOffset,
            spreadHint:
              parsed.spreadIndex !== undefined && parsed.totalSpreads !== undefined
                ? { index: parsed.spreadIndex, totalSpreads: parsed.totalSpreads }
                : undefined,
          };
          currentCharOffsetRef.current = parsed.charOffset;
          setChapterIndex(clampedChapter);
        } else if (
          !parsed &&
          loaded.progressPercent > 0 &&
          loaded.progressPercent < 100 &&
          loaded.chapters.length > 0
        ) {
          const weights = loaded.chapters.map((ch) =>
            typeof ch.charWeight === "number" && Number.isFinite(ch.charWeight) && ch.charWeight > 0
              ? ch.charWeight
              : 1
          );
          const totalWeight = weights.reduce((sum, w) => sum + w, 0);
          const targetWeight = Math.min(1, Math.max(0, loaded.progressPercent / 100)) * totalWeight;
          let running = 0;
          let targetChapter = 0;
          let chapterFraction = 0;
          for (let i = 0; i < weights.length; i += 1) {
            const w = weights[i];
            if (targetWeight <= running + w || i === weights.length - 1) {
              targetChapter = i;
              chapterFraction = w > 0 ? Math.min(1, Math.max(0, (targetWeight - running) / w)) : 0;
              break;
            }
            running += w;
          }
          pendingPositionRef.current = { kind: "fraction", fraction: chapterFraction };
          currentCharOffsetRef.current = 0;
          setChapterIndex(targetChapter);
        } else {
          pendingPositionRef.current = { kind: "start" };
          currentCharOffsetRef.current = 0;
          setChapterIndex(0);
        }
        setLoadingManifest(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setErrorMsg(err instanceof Error ? err.message : String(err));
        setLoadingManifest(false);
      });

    return () => {
      cancelled = true;
    };
    // Intentionally keyed on book.id; callbacks and targetAnchor handled separately.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book.id]);

  // Cancel any scheduled jump animation frames on unmount.
  useEffect(() => {
    return () => {
      if (jumpRafRef.current.raf1) {
        cancelAnimationFrame(jumpRafRef.current.raf1);
        jumpRafRef.current.raf1 = 0;
      }
      if (jumpRafRef.current.raf2) {
        cancelAnimationFrame(jumpRafRef.current.raf2);
        jumpRafRef.current.raf2 = 0;
      }
    };
  }, []);

  // Resolve cached chapters synchronously before paint so turning pages never flashes the old chapter.
  useLayoutEffect(() => {
    if (!manifest || manifest.chapters.length === 0) return;
    const safeIdx = Math.min(Math.max(0, chapterIndex), manifest.chapters.length - 1);
    const cached = chapterCacheRef.current.get(safeIdx);
    if (cached) {
      footnoteReqIdRef.current += 1;
      setFootnotePopup(null);
      setChapterPayload(cached);
      setLoadingChapter(false);
    }
  }, [manifest, chapterIndex]);

  // Fetch chapter HTML whenever manifest or chapterIndex changes.
  useEffect(() => {
    if (!manifest) return;
    if (manifest.chapters.length === 0) {
      setChapterPayload(null);
      return;
    }

    const safeIdx = Math.min(Math.max(0, chapterIndex), manifest.chapters.length - 1);
    const cached = chapterCacheRef.current.get(safeIdx);
    if (cached) {
      footnoteReqIdRef.current += 1;
      setFootnotePopup(null);
      setChapterPayload(cached);
      setLoadingChapter(false);
      return;
    }

    let cancelled = false;
    footnoteReqIdRef.current += 1;
    setIsContentRevealed(false);
    setSuppressTransformTransition(true);
    setLoadingChapter(true);
    setFootnotePopup(null);

    getReflowableChapter(manifest.bookId, safeIdx)
      .then((payload) => {
        if (cancelled) return;
        chapterCacheRef.current.set(safeIdx, payload);
        setChapterPayload(payload);
        setLoadingChapter(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setErrorMsg(err instanceof Error ? err.message : String(err));
        setLoadingChapter(false);
      });

    return () => {
      cancelled = true;
    };
  }, [manifest, chapterIndex]);

  // Sanitize current chapter HTML strictly offline-safe.
  const sanitized = useMemo(() => {
    if (!chapterPayload) {
      return {
        html: "",
        footnotes: {} as Record<string, FootnoteContent>,
        referencedAssets: [] as string[],
        plainText: "",
      };
    }
    const dataMap: Record<string, string> = {};
    dataUriCacheRef.current.forEach((value, key) => {
      dataMap[key] = value;
    });
    return sanitizeBookHtml(chapterPayload.html, {
      bookId: chapterPayload.bookId,
      chapterHref: chapterPayload.href,
      dataUriMap: dataMap,
      useOliveProtocol: isTauriRuntime(),
    });
  }, [chapterPayload]);

  // Resolve a book-internal href (e.g. from ToC or cross-chapter links) to chapter + fragment.
  const resolveHrefTarget = useCallback(
    (href: string): { chapterIndex: number; fragment: string | null } | null => {
      if (!manifest) return null;
      const { path, fragment } = normalizeHrefPath(href);
      if (!path) {
        return { chapterIndex, fragment };
      }
      const match = manifest.chapters.find(
        (ch) => normalizeHrefPath(ch.href).path === path
      );
      if (match) {
        return { chapterIndex: match.index, fragment };
      }
      // Fallback: match by filename tail if folder prefix differs.
      const tail = path.split("/").pop() ?? path;
      const tailMatch = manifest.chapters.find(
        (ch) => (normalizeHrefPath(ch.href).path.split("/").pop() ?? "") === tail
      );
      if (tailMatch) {
        return { chapterIndex: tailMatch.index, fragment };
      }
      return null;
    },
    [chapterIndex, manifest]
  );

  // Measure column count and reposition to pending anchor/fragment/offset.
  const repositionToPending = useCallback(() => {
    const colEl = columnsRef.current;
    if (!colEl) return;
    if (chapterPayload && chapterPayload.chapterIndex !== chapterIndex) {
      return;
    }

    if (viewportRef.current) {
      viewportRef.current.scrollLeft = 0;
    }

    const pending = pendingPositionRef.current ??
      (metrics.effectiveLayout === "scroll"
        ? { kind: "fraction" as const, fraction: currentScrollFractionRef.current }
        : {
            kind: "charOffset" as const,
            offset: currentCharOffsetRef.current,
          });

    if (metrics.effectiveLayout === "scroll") {
      setTotalSpreads(1);
      setLiveMeasure({ chapterIndex: -1, columns: 1, cacheKey: null });
      setSpreadIndex(0);
      const scroller = scrollContainerRef.current;
      if (scroller) {
        if (pending.kind === "fragment") {
          const target = colEl.querySelector(`#${escapeSelectorId(pending.id)}`);
          if (target instanceof HTMLElement) {
            target.scrollIntoView({ block: "start" });
          }
        } else if (pending.kind === "charOffset" && pending.offset > 0) {
          const range = createCharRangeForOffset(colEl, pending.offset);
          if (range) {
            const rect = range.getBoundingClientRect();
            const scrollerRect = scroller.getBoundingClientRect();
            scroller.scrollTop = Math.max(
              0,
              scroller.scrollTop + (rect.top - scrollerRect.top) - 40
            );
          }
        } else if (pending.kind === "fraction") {
          const clamped = Math.min(1, Math.max(0, pending.fraction));
          const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          scroller.scrollTop = Math.round(maxScroll * clamped);
        } else if (pending.kind === "end") {
          scroller.scrollTop = scroller.scrollHeight;
        } else {
          scroller.scrollTop = 0;
        }
        const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        const settledFrac =
          maxScroll > 0 ? Math.min(1, Math.max(0, scroller.scrollTop / maxScroll)) : 1;
        currentScrollFractionRef.current = settledFrac;
        setScrollFraction(settledFrac);
        currentCharOffsetRef.current = Math.floor(settledFrac * sanitized.plainText.length);
      }
      pendingPositionRef.current = null;
      setPositionVersion((v) => v + 1);
      return;
    }

    const computedColumns = measureRenderedColumns(colEl, metrics);
    const computedSpreads = Math.max(1, Math.ceil(computedColumns / metrics.columnsPerSpread));
    if (chapterPayload) {
      setLiveMeasure({
        chapterIndex: chapterPayload.chapterIndex,
        columns: computedColumns,
        cacheKey: pageMapCacheKey,
      });
    }
    setTotalSpreads(computedSpreads);

    let nextSpread = 0;
    if (pending.kind === "end") {
      nextSpread = Math.max(0, computedSpreads - 1);
    } else if (pending.kind === "spread") {
      nextSpread = Math.min(Math.max(0, pending.index), computedSpreads - 1);
    } else if (pending.kind === "fraction") {
      const clamped = Math.min(1, Math.max(0, pending.fraction));
      nextSpread = Math.min(
        computedSpreads - 1,
        Math.max(0, Math.round(clamped * Math.max(0, computedSpreads - 1)))
      );
    } else if (pending.kind === "fragment") {
      const targetEl = colEl.querySelector(`#${escapeSelectorId(pending.id)}`);
      if (targetEl) {
        nextSpread = measureTargetSpreadIndex(colEl, targetEl, metrics, computedSpreads);
      }
    } else if (pending.kind === "charOffset") {
      if (pending.spreadHint && pending.spreadHint.totalSpreads === computedSpreads) {
        nextSpread = Math.min(Math.max(0, pending.spreadHint.index), computedSpreads - 1);
      } else {
        const measuredSpread = measureCharOffsetSpreadIndex(
          colEl,
          pending.offset,
          metrics,
          computedSpreads
        );
        if (measuredSpread !== null) {
          nextSpread = measuredSpread;
        } else {
          nextSpread = estimateSpreadForCharOffset(
            sanitized.plainText.length,
            pending.offset,
            computedSpreads
          );
        }
      }
    }

    const clampedNextSpread = Math.min(Math.max(0, nextSpread), computedSpreads - 1);
    pendingPositionRef.current = null;
    setSpreadIndex(clampedNextSpread);
    setPositionVersion((v) => v + 1);
  }, [chapterIndex, chapterPayload, metrics, pageMapCacheKey, sanitized.plainText.length]);

  const scheduleInstantReposition = useCallback(() => {
    if (jumpRafRef.current.raf1) {
      cancelAnimationFrame(jumpRafRef.current.raf1);
    }
    if (jumpRafRef.current.raf2) {
      cancelAnimationFrame(jumpRafRef.current.raf2);
    }
    setSuppressTransformTransition(true);
    jumpRafRef.current.raf1 = requestAnimationFrame(() => {
      jumpRafRef.current.raf1 = 0;
      repositionToPending();
      jumpRafRef.current.raf2 = requestAnimationFrame(() => {
        jumpRafRef.current.raf2 = 0;
        setSuppressTransformTransition(false);
      });
    });
  }, [repositionToPending]);

  // Handle external `targetAnchor` jumps (from In-Book Search or Bookmarks).
  useEffect(() => {
    if (!targetAnchor) {
      lastAppliedTargetAnchorRef.current = null;
      return;
    }
    if (!manifest) return;
    if (lastAppliedTargetAnchorRef.current === targetAnchor) return;
    lastAppliedTargetAnchorRef.current = targetAnchor;

    const parsed = parseAnchor(targetAnchor);
    if (!parsed) return;
    footnoteReqIdRef.current += 1;
    setFootnotePopup(null);
    const clamped = Math.min(
      Math.max(0, parsed.chapterIndex),
      Math.max(0, manifest.chapters.length - 1)
    );
    pendingPositionRef.current = {
      kind: "charOffset",
      offset: parsed.charOffset,
      spreadHint:
        parsed.endCharOffset === undefined &&
        parsed.spreadIndex !== undefined &&
        parsed.totalSpreads !== undefined
          ? { index: parsed.spreadIndex, totalSpreads: parsed.totalSpreads }
          : undefined,
    };
    currentCharOffsetRef.current = parsed.charOffset;
    if (clamped !== chapterIndex) {
      setSuppressTransformTransition(true);
      setChapterIndex(clamped);
    } else {
      scheduleInstantReposition();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetAnchor, manifest]);

  // Handle external `targetHref` jumps (from ToC drawer).
  useEffect(() => {
    if (!targetHref) {
      lastAppliedTargetHrefRef.current = null;
      return;
    }
    if (!manifest) return;
    if (lastAppliedTargetHrefRef.current === targetHref) return;
    lastAppliedTargetHrefRef.current = targetHref;

    const resolved = resolveHrefTarget(targetHref);
    if (!resolved) return;

    footnoteReqIdRef.current += 1;
    setFootnotePopup(null);
    pendingPositionRef.current = resolved.fragment
      ? { kind: "fragment", id: resolved.fragment }
      : { kind: "start" };
    if (resolved.chapterIndex !== chapterIndex) {
      setSuppressTransformTransition(true);
      setChapterIndex(resolved.chapterIndex);
    } else {
      scheduleInstantReposition();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetHref, manifest]);

  // Synchronously measure and reposition BEFORE paint whenever chapter HTML,
  // layout metrics, or typography settings change, then reveal smoothly on the exact page.
  useLayoutEffect(() => {
    if (!chapterPayload || loadingChapter || chapterPayload.chapterIndex !== chapterIndex) {
      return;
    }
    const colEl = columnsRef.current;
    if (!colEl) return;

    applySearchHighlights(colEl, highlightQuery);
    setSuppressTransformTransition(true);
    repositionToPending();

    let raf2 = 0;
    let raf3 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        initialLoadRef.current = false;
        setIsContentRevealed(true);
        raf3 = requestAnimationFrame(() => {
          setSuppressTransformTransition(false);
        });
      });
    });

    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
      if (raf3) cancelAnimationFrame(raf3);
    };
  }, [
    chapterPayload,
    loadingChapter,
    chapterIndex,
    sanitized.html,
    highlightQuery,
    metrics,
    settings.fontFamily,
    settings.fontSize,
    settings.lineHeight,
    repositionToPending,
  ]);

  // Attach image fallback & re-measure listener for Light Novel illustrations.
  useEffect(() => {
    const colEl = columnsRef.current;
    if (!colEl || !chapterPayload || loadingChapter || chapterPayload.chapterIndex !== chapterIndex) {
      return;
    }

    let cancelled = false;
    const bookId = chapterPayload.bookId;
    const images = Array.from(colEl.querySelectorAll("img"));
    const cleanups: Array<() => void> = [];

    const remeasureForImage = () => {
      if (cancelled || activeBookIdRef.current !== bookId) return;
      setPositionVersion((v) => v + 1);
      if (metrics.effectiveLayout === "scroll") return;
      const cols = measureRenderedColumns(colEl, metrics);
      const nextTotal = Math.max(1, Math.ceil(cols / metrics.columnsPerSpread));
      setLiveMeasure({
        chapterIndex: chapterPayload.chapterIndex,
        columns: cols,
        cacheKey: pageMapCacheKey,
      });
      setTotalSpreads(nextTotal);
      setSpreadIndex((prev) => Math.min(prev, nextTotal - 1));
    };

    for (const img of images) {
      const onLoad = () => {
        remeasureForImage();
      };

      const onError = () => {
        if (cancelled || activeBookIdRef.current !== bookId) return;
        const resourcePath = img.getAttribute("data-olive-resource");
        if (!resourcePath || img.dataset.oliveFallbackTried === "1") {
          return;
        }
        img.dataset.oliveFallbackTried = "1";
        const cached = dataUriCacheRef.current.get(resourcePath);
        if (cached) {
          img.src = cached;
          return;
        }
        if (!isTauriRuntime()) return;

        readReflowableResourceBase64(bookId, resourcePath)
          .then((res) => {
            if (cancelled || activeBookIdRef.current !== bookId) return;
            const uri = `data:${res.mimeType};base64,${res.dataBase64}`;
            dataUriCacheRef.current.set(resourcePath, uri);
            img.src = uri;
          })
          .catch(() => {
            // Keep broken image indicator unobtrusive if resource is missing.
          });
      };

      img.addEventListener("load", onLoad);
      img.addEventListener("error", onError);
      cleanups.push(() => {
        img.removeEventListener("load", onLoad);
        img.removeEventListener("error", onError);
      });

      // Handle already-settled images or non-protocol fallback.
      if (!img.getAttribute("src") && img.getAttribute("data-olive-resource")) {
        onError();
      } else if (img.complete) {
        if (img.naturalWidth > 0) {
          remeasureForImage();
        } else if (img.getAttribute("data-olive-resource")) {
          onError();
        }
      }
    }

    return () => {
      cancelled = true;
      for (const fn of cleanups) fn();
    };
  }, [chapterIndex, chapterPayload, loadingChapter, sanitized.html, metrics, pageMapCacheKey]);

  const chapterWeights = useMemo(
    () => (manifest?.chapters ?? []).map((c) => Math.max(1, c.charWeight ?? 1)),
    [manifest]
  );

  // Measure and cache exact rendered column/page counts for the entire book
  // using an off-screen mirror with identical CSS typography & dimensions.
  useEffect(() => {
    if (!manifest || !pageMapCacheKey || metrics.effectiveLayout === "scroll") {
      return;
    }

    const expectedCount = manifest.chapters.length;
    if (expectedCount === 0) return;

    const cached = loadCachedPageMap(pageMapCacheKey, expectedCount);
    if (cached) {
      setChapterPageMap({ cacheKey: pageMapCacheKey, counts: cached });
      return;
    }

    setChapterPageMap(null);

    if (!isTauriRuntime()) {
      return;
    }

    let cancelled = false;
    let rafId: number | null = null;
    let hostEl: HTMLDivElement | null = null;

    const cleanupHost = () => {
      if (hostEl && hostEl.parentNode) {
        hostEl.parentNode.removeChild(hostEl);
      }
      hostEl = null;
    };

    const debounceTimer = window.setTimeout(async () => {
      try {
        let items: ReflowableChapterHtmlItem[];
        if (allChaptersHtmlRef.current && allChaptersHtmlRef.current.bookId === manifest.bookId) {
          items = allChaptersHtmlRef.current.items;
        } else {
          items = await getAllReflowableChapters(manifest.bookId);
          if (cancelled) return;
          allChaptersHtmlRef.current = { bookId: manifest.bookId, items };

          // Pre-warm chapterCacheRef so fast chapter turns never flash "Loading chapter...".
          for (const item of items) {
            if (!chapterCacheRef.current.has(item.chapterIndex)) {
              const summary = manifest.chapters[item.chapterIndex];
              const slashIdx = item.href.lastIndexOf("/");
              const basePath = slashIdx >= 0 ? item.href.slice(0, slashIdx) : "";
              chapterCacheRef.current.set(item.chapterIndex, {
                bookId: manifest.bookId,
                chapterIndex: item.chapterIndex,
                chapterCount: manifest.chapters.length,
                title: summary?.title ?? "",
                href: item.href,
                basePath,
                html: item.html,
              });
            }
          }
        }

        if (cancelled || items.length !== expectedCount) return;

        // Hidden measurement container matching the exact active reader geometry & font.
        hostEl = document.createElement("div");
        hostEl.setAttribute("aria-hidden", "true");
        hostEl.style.position = "fixed";
        hostEl.style.left = "-100000px";
        hostEl.style.top = "0";
        hostEl.style.width = `${metrics.viewportWidthPx}px`;
        hostEl.style.height = `${metrics.viewportHeightPx}px`;
        hostEl.style.overflow = "hidden";
        hostEl.style.visibility = "hidden";
        hostEl.style.pointerEvents = "none";
        hostEl.style.contain = "layout style paint";

        const colEl = document.createElement("div");
        colEl.className = "reflow-prose reflow-columns";
        colEl.style.fontFamily = `${formatCssFontFamily(settings.fontFamily)}, var(--font-serif)`;
        colEl.style.fontSize = `${settings.fontSize}px`;
        colEl.style.lineHeight = String(settings.lineHeight);
        colEl.style.height = `${metrics.viewportHeightPx}px`;
        colEl.style.columnWidth = `${metrics.columnWidthPx}px`;
        colEl.style.columnGap = `${metrics.columnGapPx}px`;
        colEl.style.setProperty(
          "--reflow-illustration-max-h",
          `${Math.max(220, metrics.viewportHeightPx - 24)}px`
        );
        hostEl.appendChild(colEl);
        document.body.appendChild(hostEl);

        const counts = new Array<number>(expectedCount).fill(1);
        const BLANK_PX =
          "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
        let idx = 0;

        const stepBatch = () => {
          if (cancelled || !hostEl) {
            cleanupHost();
            return;
          }

          const batchEnd = Math.min(expectedCount, idx + 6);
          for (; idx < batchEnd; idx += 1) {
            const item = items[idx];
            const clean = sanitizeBookHtml(item.html, {
              bookId: manifest.bookId,
              chapterHref: item.href,
              useOliveProtocol: false,
            });
            colEl.innerHTML = clean.html;
            // Avoid triggering redundant network/protocol loads for background pagination.
            const imgs = colEl.querySelectorAll("img");
            for (const img of imgs) {
              img.setAttribute("src", BLANK_PX);
            }
            counts[idx] = Math.max(1, measureRenderedColumns(colEl, metrics));
          }

          if (idx < expectedCount) {
            rafId = requestAnimationFrame(stepBatch);
          } else {
            cleanupHost();
            saveCachedPageMap(pageMapCacheKey, counts);
            setChapterPageMap({ cacheKey: pageMapCacheKey, counts });
          }
        };

        rafId = requestAnimationFrame(stepBatch);
      } catch {
        cleanupHost();
        // Leave chapterPageCounts null if batch cap exceeded or read failed.
      }
    }, 140);

    return () => {
      cancelled = true;
      window.clearTimeout(debounceTimer);
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
      }
      cleanupHost();
    };
  }, [
    manifest,
    pageMapCacheKey,
    metrics,
    settings.fontFamily,
    settings.fontSize,
    settings.lineHeight,
  ]);

  // Keep cached count for the active chapter synced whenever images finish loading,
  // strictly guarded so a previous chapter's or layout's DOM measurement never overwrites another cache.
  useEffect(() => {
    if (
      !pageMapCacheKey ||
      !chapterPageCounts ||
      metrics.effectiveLayout === "scroll" ||
      loadingChapter ||
      chapterPayload?.chapterIndex !== chapterIndex ||
      liveMeasure.chapterIndex !== chapterIndex ||
      liveMeasure.cacheKey !== pageMapCacheKey
    ) {
      return;
    }
    const safeCols = Math.max(1, liveMeasure.columns);
    if (
      chapterIndex >= 0 &&
      chapterIndex < chapterPageCounts.length &&
      chapterPageCounts[chapterIndex] !== safeCols
    ) {
      const next = chapterPageCounts.slice();
      next[chapterIndex] = safeCols;
      saveCachedPageMap(pageMapCacheKey, next);
      setChapterPageMap({ cacheKey: pageMapCacheKey, counts: next });
    }
  }, [
    chapterIndex,
    chapterPageCounts,
    chapterPayload?.chapterIndex,
    liveMeasure.cacheKey,
    liveMeasure.chapterIndex,
    liveMeasure.columns,
    loadingChapter,
    metrics.effectiveLayout,
    pageMapCacheKey,
  ]);

  const exactPageInfo = useMemo(() => {
    if (!chapterPageCounts || metrics.effectiveLayout === "scroll") {
      return null;
    }
    const activeChapterColumns =
      liveMeasure.chapterIndex === chapterIndex &&
      liveMeasure.cacheKey === pageMapCacheKey
        ? liveMeasure.columns
        : Math.max(1, chapterPageCounts[chapterIndex] ?? 1);
    return computeExactBookPageInfo(
      chapterIndex,
      chapterPageCounts,
      activeChapterColumns,
      spreadIndex,
      metrics.columnsPerSpread
    );
  }, [
    chapterIndex,
    chapterPageCounts,
    liveMeasure.cacheKey,
    liveMeasure.chapterIndex,
    liveMeasure.columns,
    metrics.columnsPerSpread,
    metrics.effectiveLayout,
    pageMapCacheKey,
    spreadIndex,
  ]);

  // Resolve real chapter title per spine index, carrying the active chapter name forward
  // across continuation spine files & illustration pages (front matter stays blank).
  const resolvedChapterTitles = useMemo(() => {
    const chapters = manifest?.chapters ?? [];
    if (chapters.length === 0) return [] as string[];

    const normalizeHref = (raw: string): string => {
      const noFrag = raw.split("#")[0] ?? raw;
      try {
        return decodeURIComponent(noFrag).trim().toLowerCase();
      } catch {
        return noFrag.trim().toLowerCase();
      }
    };

    const tocTitleBySpineIdx = new Map<number, string>();
    const spineIdxByHref = new Map<string, number>();
    for (const ch of chapters) {
      spineIdxByHref.set(normalizeHref(ch.href), ch.index);
    }

    for (const entry of manifest?.toc ?? []) {
      const label = entry.label.trim();
      if (!label) continue;
      const idx = spineIdxByHref.get(normalizeHref(entry.href));
      if (idx !== undefined && !tocTitleBySpineIdx.has(idx)) {
        tocTitleBySpineIdx.set(idx, label);
      }
    }

    const result: string[] = [];
    let activeTitle = "";
    for (const ch of chapters) {
      const raw = (ch.title ?? "").trim();
      const explicitTitle = raw || tocTitleBySpineIdx.get(ch.index) || "";
      if (explicitTitle) {
        activeTitle = explicitTitle;
      }
      result.push(activeTitle);
    }
    return result;
  }, [manifest]);

  const chapterCount = manifest?.chapters.length ?? 0;
  const bookDisplayTitle = manifest?.metadata.title || book.title;

  // Resolve chapter title, inheriting the active chapter name on continuation spine files/illustrations.
  const displayChapterTitle = useMemo(() => {
    const rawTitle = (chapterPayload?.title ?? "").trim();
    if (rawTitle) {
      return rawTitle;
    }
    if (sanitized.html && typeof DOMParser !== "undefined") {
      try {
        const doc = new DOMParser().parseFromString(sanitized.html, "text/html");
        const heading = doc.querySelector("h1, h2");
        const headingText = (heading?.textContent ?? "").replace(/\s+/g, " ").trim();
        if (
          headingText &&
          headingText.length <= 90 &&
          headingText.toLowerCase() !== bookDisplayTitle.trim().toLowerCase()
        ) {
          return headingText;
        }
      } catch {
        // Fall through to inherited active chapter title.
      }
    }
    return resolvedChapterTitles[chapterIndex] ?? "";
  }, [chapterIndex, chapterPayload?.title, resolvedChapterTitles, sanitized.html, bookDisplayTitle]);

  // Keep `currentCharOffsetRef` synced & report progress upward whenever spread/chapter/scroll settles.
  useEffect(() => {
    if (
      !manifest ||
      !chapterPayload ||
      loadingChapter ||
      chapterPayload.chapterIndex !== chapterIndex ||
      pendingPositionRef.current !== null
    ) {
      return;
    }

    if (metrics.effectiveLayout === "scroll") {
      const scroller = scrollContainerRef.current;
      const maxScroll = scroller
        ? Math.max(0, scroller.scrollHeight - scroller.clientHeight)
        : 0;
      const frac =
        scroller && maxScroll > 0
          ? Math.min(1, Math.max(0, scroller.scrollTop / maxScroll))
          : 1;
      currentScrollFractionRef.current = frac;
      const offset = Math.floor(frac * sanitized.plainText.length);
      currentCharOffsetRef.current = offset;
      const overall = calculateWeightedBookProgressPercent(
        chapterIndex,
        chapterWeights,
        frac
      );
      onProgressChange?.({
        bookId: manifest.bookId,
        chapterIndex,
        chapterCount: manifest.chapters.length,
        chapterTitle: displayChapterTitle || chapterPayload.title,
        spreadIndex: 0,
        totalSpreads: 1,
        progressPercent: overall,
        anchor: formatAnchor(chapterIndex, offset),
      });
      return;
    }

    const colEl = columnsRef.current;
    const measuredOffset = colEl
      ? findFirstCharOffsetForSpread(colEl, spreadIndex, metrics)
      : null;
    const effectiveOffset =
      measuredOffset !== null
        ? measuredOffset
        : estimateCharOffsetForSpread(
            sanitized.plainText.length,
            spreadIndex,
            totalSpreads
          );
    currentCharOffsetRef.current = effectiveOffset;
    const anchor = formatAnchor(chapterIndex, effectiveOffset, {
      spreadIndex,
      totalSpreads,
    });
    const chapterFrac =
      (Math.min(Math.max(0, spreadIndex), Math.max(1, totalSpreads) - 1) + 1) /
      Math.max(1, totalSpreads);
    const progressPercent = exactPageInfo
      ? exactPageInfo.progressPercent
      : calculateWeightedBookProgressPercent(
          chapterIndex,
          chapterWeights,
          chapterFrac
        );

    onProgressChange?.({
      bookId: manifest.bookId,
      chapterIndex,
      chapterCount: manifest.chapters.length,
      chapterTitle: displayChapterTitle || chapterPayload.title,
      spreadIndex,
      totalSpreads,
      progressPercent,
      anchor,
      currentPage: exactPageInfo?.leftPage,
      totalPages: exactPageInfo?.totalPages,
    });
  }, [
    manifest,
    chapterPayload,
    loadingChapter,
    chapterIndex,
    chapterWeights,
    displayChapterTitle,
    exactPageInfo,
    metrics,
    positionVersion,
    spreadIndex,
    totalSpreads,
    sanitized.plainText.length,
    onProgressChange,
  ]);

  // Page & chapter navigation actions.
  const goNext = useCallback(() => {
    if (!manifest || loadingChapter) return;
    setFootnotePopup(null);

    if (metrics.effectiveLayout === "scroll") {
      if (chapterIndex < manifest.chapters.length - 1) {
        pendingPositionRef.current = { kind: "start" };
        setSuppressTransformTransition(true);
        setSpreadIndex(0);
        setChapterIndex((prev) => prev + 1);
      }
      return;
    }

    if (spreadIndex < totalSpreads - 1) {
      setSpreadIndex((prev) => prev + 1);
    } else if (chapterIndex < manifest.chapters.length - 1) {
      pendingPositionRef.current = { kind: "start" };
      setSuppressTransformTransition(true);
      setSpreadIndex(0);
      setChapterIndex((prev) => prev + 1);
    }
  }, [chapterIndex, loadingChapter, manifest, metrics.effectiveLayout, spreadIndex, totalSpreads]);

  const goPrev = useCallback(() => {
    if (!manifest || loadingChapter) return;
    setFootnotePopup(null);

    if (metrics.effectiveLayout === "scroll") {
      if (chapterIndex > 0) {
        pendingPositionRef.current = { kind: "start" };
        setSuppressTransformTransition(true);
        setSpreadIndex(0);
        setChapterIndex((prev) => prev - 1);
      }
      return;
    }

    if (spreadIndex > 0) {
      setSpreadIndex((prev) => prev - 1);
    } else if (chapterIndex > 0) {
      const prevIdx = chapterIndex - 1;
      const prevCols = chapterPageCounts?.[prevIdx] ?? 1;
      const prevLastSpread = Math.max(
        0,
        Math.ceil(Math.max(1, prevCols) / metrics.columnsPerSpread) - 1
      );
      pendingPositionRef.current = { kind: "end" };
      setSuppressTransformTransition(true);
      setSpreadIndex(prevLastSpread);
      setChapterIndex(prevIdx);
    }
  }, [
    chapterIndex,
    chapterPageCounts,
    loadingChapter,
    manifest,
    metrics.columnsPerSpread,
    metrics.effectiveLayout,
    spreadIndex,
  ]);

  // Reset pick unit to Sentence whenever entering pick mode.
  useEffect(() => {
    if (isPickingBookmark) {
      setPickUnit("sentence");
    }
  }, [isPickingBookmark]);

  // Clear hover preview rectangles when pick mode exits or location/unit changes.
  useEffect(() => {
    setHoverRects([]);
  }, [isPickingBookmark, chapterIndex, spreadIndex, pickUnit]);

  // Trigger a brief highlight flash when saving or jumping to a passage bookmark.
  useEffect(() => {
    if (!flashBookmarkRequest) {
      lastFlashedSeqRef.current = -1;
      setFlashingAnchor(null);
      return;
    }
    if (flashBookmarkRequest.seq === lastFlashedSeqRef.current) {
      return;
    }
    const targetChapter = parseAnchor(flashBookmarkRequest.anchor)?.chapterIndex;
    if (
      loadingChapter ||
      !isContentRevealed ||
      !chapterPayload ||
      (targetChapter !== undefined && chapterPayload.chapterIndex !== targetChapter)
    ) {
      return;
    }
    lastFlashedSeqRef.current = flashBookmarkRequest.seq;
    setFlashingAnchor(flashBookmarkRequest.anchor);
    const timer = window.setTimeout(() => {
      setFlashingAnchor(null);
    }, 1800);
    return () => {
      window.clearTimeout(timer);
    };
  }, [flashBookmarkRequest, loadingChapter, isContentRevealed, chapterPayload]);

  // Project saved passage bookmarks for the active chapter onto the zero-reflow overlay layer.
  useLayoutEffect(() => {
    const colEl = columnsRef.current;
    if (
      !colEl ||
      !chapterPayload ||
      loadingChapter ||
      chapterPayload.chapterIndex !== chapterIndex ||
      !bookmarks ||
      bookmarks.length === 0
    ) {
      setSavedBookmarkMarkers([]);
      return;
    }

    const nextMarkers: Array<{
      id: number;
      anchor: string;
      rects: OverlayRect[];
      firstRect: OverlayRect | null;
    }> = [];

    for (const bm of bookmarks) {
      const parsed = parseAnchor(bm.anchor);
      if (
        !parsed ||
        parsed.chapterIndex !== chapterIndex ||
        parsed.endCharOffset === undefined ||
        parsed.endCharOffset <= parsed.charOffset
      ) {
        continue;
      }
      const range = createCharRangeForSpan(
        colEl,
        parsed.charOffset,
        parsed.endCharOffset
      );
      if (!range) continue;
      const rects = extractRangeOverlayRects(colEl, range, metrics, spreadIndex);
      if (rects.length > 0) {
        nextMarkers.push({
          id: bm.id,
          anchor: bm.anchor,
          rects,
          firstRect: rects[0],
        });
      }
    }

    setSavedBookmarkMarkers(nextMarkers);
  }, [
    bookmarks,
    chapterIndex,
    chapterPayload,
    loadingChapter,
    sanitized.html,
    metrics,
    spreadIndex,
    positionVersion,
    settings.fontFamily,
    settings.fontSize,
    settings.lineHeight,
  ]);

  // Capture-phase Escape handler so bookmark pick mode and footnote popups dismiss
  // before ReaderShell closes the book.
  useEffect(() => {
    const handlePickEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !isPickingBookmarkRef.current) return;
      if (isModalOverlayOpen({ includeReaderDrawer: true })) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onCancelBookmarkPick?.();
    };

    const handleFootnoteEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !footnotePopupRef.current) return;
      if (isModalOverlayOpen({ includeReaderDrawer: true })) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      footnoteReqIdRef.current += 1;
      setFootnotePopup(null);
    };

    const handleOutsidePointerDown = (event: PointerEvent) => {
      if (!footnotePopupRef.current) return;
      const target = event.target as HTMLElement | null;
      if (
        target?.closest(".reflow-footnote-popup") ||
        target?.closest('a[data-olive-noteref="true"]')
      ) {
        return;
      }
      footnoteReqIdRef.current += 1;
      setFootnotePopup(null);
    };

    const handleWindowResize = () => {
      if (!footnotePopupRef.current) return;
      footnoteReqIdRef.current += 1;
      setFootnotePopup(null);
    };

    window.addEventListener("keydown", handlePickEscape, true);
    window.addEventListener("keydown", handleFootnoteEscape, true);
    window.addEventListener("pointerdown", handleOutsidePointerDown, true);
    window.addEventListener("resize", handleWindowResize);
    return () => {
      window.removeEventListener("keydown", handlePickEscape, true);
      window.removeEventListener("keydown", handleFootnoteEscape, true);
      window.removeEventListener("pointerdown", handleOutsidePointerDown, true);
      window.removeEventListener("resize", handleWindowResize);
    };
  }, [onCancelBookmarkPick]);

  // Keyboard & mouse navigation shortcuts.
  useEffect(() => {
    const nextBindings = [
      getShortcutBinding(settings.shortcuts, "nextPage", "ArrowRight"),
      getShortcutBinding(settings.shortcuts, "nextPageSecondary", "MouseForward"),
    ];
    const prevBindings = [
      getShortcutBinding(settings.shortcuts, "prevPage", "ArrowLeft"),
      getShortcutBinding(settings.shortcuts, "prevPageSecondary", "MouseBack"),
    ];

    const handleKeyDown = (event: KeyboardEvent) => {
      if (isPickingBookmarkRef.current) {
        return;
      }
      if (isModalOverlayOpen({ includeReaderDrawer: true })) {
        return;
      }

      const target = event.target as HTMLElement | null;
      const isTextInput =
        target &&
        ((target.tagName === "INPUT" &&
          (target as HTMLInputElement).type !== "range") ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);

      if (isTextInput) {
        return;
      }

      if (matchesAnyShortcut(event, nextBindings)) {
        event.preventDefault();
        goNext();
      } else if (matchesAnyShortcut(event, prevBindings)) {
        event.preventDefault();
        goPrev();
      } else if (!event.ctrlKey && !event.metaKey && !event.altKey) {
        if (event.key === "PageDown" && metrics.effectiveLayout !== "scroll") {
          event.preventDefault();
          goNext();
        } else if (event.key === "PageUp" && metrics.effectiveLayout !== "scroll") {
          event.preventDefault();
          goPrev();
        } else if (event.key === " " && metrics.effectiveLayout !== "scroll") {
          if (target?.closest("button, a, [role='button'], [role='slider'], summary")) {
            return;
          }
          const sel = window.getSelection();
          if (sel && !sel.isCollapsed) return;
          event.preventDefault();
          if (event.shiftKey) {
            goPrev();
          } else {
            goNext();
          }
        }
      }
    };

    const handleMouseDown = (event: MouseEvent) => {
      if (isPickingBookmarkRef.current) return;
      if (event.button !== 3 && event.button !== 4) return;
      if (isModalOverlayOpen({ includeReaderDrawer: true })) return;

      if (matchesAnyMouseShortcut(event, nextBindings)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        goNext();
      } else if (matchesAnyMouseShortcut(event, prevBindings)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        goPrev();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("mousedown", handleMouseDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("mousedown", handleMouseDown);
    };
  }, [goNext, goPrev, metrics.effectiveLayout, settings.shortcuts]);

  // Inline footnote lookup & internal link interception.
  const openFootnoteFromAnchor = useCallback(
    async (anchorEl: HTMLAnchorElement, clickEvent: ReactMouseEvent) => {
      const targetId = anchorEl.getAttribute("data-olive-footnote-target") ?? "";
      const targetHrefAttr =
        anchorEl.getAttribute("data-olive-footnote-href") ??
        anchorEl.getAttribute("data-olive-internal-href") ??
        "";

      const reqId = footnoteReqIdRef.current + 1;
      footnoteReqIdRef.current = reqId;
      const originBookId = manifest?.bookId ?? book.id;
      const originChapter = chapterIndex;
      const originSpread = spreadIndexRef.current;

      // Snapshot anchor geometry BEFORE any async fetch so detached nodes never clamp at (0,0).
      const rect = anchorEl.getBoundingClientRect();
      const rawLeft = rect.left || clickEvent.clientX;
      const rawTop = rect.bottom + 10;
      const anchorTop = rect.top || clickEvent.clientY;

      const label = (anchorEl.textContent ?? targetId).trim() || "Note";
      let htmlContent = "";

      // 1. Check sanitized footnote map from current chapter.
      if (targetId && sanitized.footnotes[targetId]) {
        htmlContent = sanitized.footnotes[targetId].html;
      }

      // 2. Check rendered DOM in current chapter.
      if (!htmlContent && targetId && columnsRef.current) {
        const localEl = columnsRef.current.querySelector(
          `#${escapeSelectorId(targetId)}`
        );
        if (localEl) {
          htmlContent = localEl.innerHTML.trim();
        }
      }

      // 3. Cross-chapter footnote (e.g., `notes.xhtml#fn12`).
      if (!htmlContent && targetHrefAttr && manifest && chapterPayload) {
        const resolved = resolveHrefTarget(targetHrefAttr);
        if (resolved && resolved.chapterIndex !== chapterIndex) {
          try {
            let otherChapter = chapterCacheRef.current.get(resolved.chapterIndex);
            if (!otherChapter) {
              otherChapter = await getReflowableChapter(
                manifest.bookId,
                resolved.chapterIndex
              );
              if (activeBookIdRef.current !== originBookId) {
                return;
              }
              chapterCacheRef.current.set(resolved.chapterIndex, otherChapter);
            }
            const otherSanitized = sanitizeBookHtml(otherChapter.html, {
              bookId: otherChapter.bookId,
              chapterHref: otherChapter.href,
              useOliveProtocol: isTauriRuntime(),
            });
            if (resolved.fragment && otherSanitized.footnotes[resolved.fragment]) {
              htmlContent = otherSanitized.footnotes[resolved.fragment].html;
            } else if (resolved.fragment) {
              const parser = new DOMParser();
              const tmpDoc = parser.parseFromString(otherSanitized.html, "text/html");
              const found = tmpDoc.getElementById(resolved.fragment);
              if (found) {
                htmlContent = found.innerHTML.trim();
              }
            }
          } catch {
            // Fall through to helpful message below.
          }
        }
      }

      if (
        footnoteReqIdRef.current !== reqId ||
        activeBookIdRef.current !== originBookId ||
        chapterIndex !== originChapter ||
        spreadIndexRef.current !== originSpread
      ) {
        return;
      }

      if (!htmlContent) {
        htmlContent = "<p>Footnote content could not be located in this volume.</p>";
      }

      const popupWidth = 340;
      const popupMaxHeight = 280;
      const margin = 16;
      const minLeft = settings.zenRailAutoHide ? margin : 56;

      const clampedLeft = Math.min(
        Math.max(minLeft, rawLeft - popupWidth / 2),
        Math.max(minLeft, window.innerWidth - popupWidth - margin)
      );
      const clampedTop =
        rawTop + popupMaxHeight > window.innerHeight - margin
          ? Math.max(margin, anchorTop - popupMaxHeight - 10)
          : Math.max(margin, rawTop);

      setFootnotePopup({
        id: targetId || "note",
        label,
        html: htmlContent,
        top: clampedTop,
        left: clampedLeft,
      });
    },
    [
      book.id,
      chapterIndex,
      chapterPayload,
      manifest,
      resolveHrefTarget,
      sanitized.footnotes,
      settings.zenRailAutoHide,
    ]
  );

  const navigateInternalHref = useCallback(
    (internalHref: string) => {
      const resolved = resolveHrefTarget(internalHref);
      if (!resolved) return;
      footnoteReqIdRef.current += 1;
      setFootnotePopup(null);
      pendingPositionRef.current = resolved.fragment
        ? { kind: "fragment", id: resolved.fragment }
        : { kind: "start" };
      if (resolved.chapterIndex !== chapterIndex) {
        setSuppressTransformTransition(true);
        setChapterIndex(resolved.chapterIndex);
      } else {
        scheduleInstantReposition();
      }
    },
    [chapterIndex, resolveHrefTarget, scheduleInstantReposition]
  );

  const handleFootnoteBodyClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement | null;
      const anchor = target?.closest("a") as HTMLAnchorElement | null;
      if (!anchor) return;
      event.preventDefault();

      if (anchor.hasAttribute("data-external-url")) {
        return;
      }

      const internalHref = anchor.getAttribute("data-olive-internal-href");
      const rawHref = anchor.getAttribute("href") ?? "";
      if (internalHref && !internalHref.startsWith("#")) {
        navigateInternalHref(internalHref);
        return;
      }
      if (rawHref.startsWith("#") || internalHref?.startsWith("#")) {
        footnoteReqIdRef.current += 1;
        setFootnotePopup(null);
      }
    },
    [navigateInternalHref]
  );

  const handleProseClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (isPickingBookmarkRef.current) {
        event.preventDefault();
        return;
      }
      const target = event.target as HTMLElement | null;
      const anchor = target?.closest("a") as HTMLAnchorElement | null;

      if (anchor) {
        event.preventDefault();

        // Block external links cleanly inside single-window offline app.
        if (anchor.hasAttribute("data-external-url")) {
          return;
        }

        // Inline footnote popup overlay.
        if (anchor.getAttribute("data-olive-noteref") === "true") {
          void openFootnoteFromAnchor(anchor, event);
          return;
        }

        // Internal book link navigation (already resolved relative to archive root by sanitizer).
        const internalHref = anchor.getAttribute("data-olive-internal-href");
        if (internalHref) {
          navigateInternalHref(internalHref);
        }
        return;
      }

      // Close active footnote popup when clicking elsewhere on the page.
      if (footnotePopup) {
        footnoteReqIdRef.current += 1;
        setFootnotePopup(null);
      }
    },
    [footnotePopup, navigateInternalHref, openFootnoteFromAnchor]
  );

  // Continuous scroll progress tracking.
  const handleScrollCanvas = useCallback(() => {
    if (footnotePopupRef.current) {
      footnoteReqIdRef.current += 1;
      setFootnotePopup(null);
    }
    if (metrics.effectiveLayout !== "scroll" || !manifest || !chapterPayload) {
      return;
    }
    const scroller = scrollContainerRef.current;
    if (!scroller) return;
    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const frac = maxScroll > 0 ? Math.min(1, Math.max(0, scroller.scrollTop / maxScroll)) : 1;
    currentScrollFractionRef.current = frac;
    setScrollFraction(frac);
    const offset = Math.floor(frac * sanitized.plainText.length);
    currentCharOffsetRef.current = offset;

    const overall = calculateWeightedBookProgressPercent(
      chapterIndex,
      chapterWeights,
      frac
    );
    onProgressChange?.({
      bookId: manifest.bookId,
      chapterIndex,
      chapterCount: manifest.chapters.length,
      chapterTitle: displayChapterTitle || chapterPayload.title,
      spreadIndex: 0,
      totalSpreads: 1,
      progressPercent: overall,
      anchor: formatAnchor(chapterIndex, offset),
    });
  }, [
    chapterIndex,
    chapterPayload,
    chapterWeights,
    displayChapterTitle,
    manifest,
    metrics.effectiveLayout,
    onProgressChange,
    sanitized.plainText.length,
  ]);

  // Reset scroll progress fraction when entering a new chapter.
  useEffect(() => {
    setScrollFraction(0);
  }, [chapterIndex]);

  const overallPercent = useMemo(() => {
    if (metrics.effectiveLayout === "scroll") {
      return calculateWeightedBookProgressPercent(
        chapterIndex,
        chapterWeights,
        scrollFraction
      );
    }
    return exactPageInfo ? exactPageInfo.progressPercent : null;
  }, [
    chapterIndex,
    chapterWeights,
    exactPageInfo,
    metrics.effectiveLayout,
    scrollFraction,
  ]);

  const canScrub =
    metrics.effectiveLayout !== "scroll" &&
    chapterPageCounts !== null &&
    chapterPageCounts.length > 0;

  const scrubPreview = useMemo(() => {
    if (!canScrub || scrubFraction === null || !chapterPageCounts) {
      return null;
    }
    const target = resolvePageTargetFromFraction(
      scrubFraction,
      chapterPageCounts,
      metrics.columnsPerSpread
    );
    return {
      ...target,
      chapterTitle: resolvedChapterTitles[target.chapterIndex] ?? "",
    };
  }, [canScrub, chapterPageCounts, metrics.columnsPerSpread, resolvedChapterTitles, scrubFraction]);

  const seekToFraction = useCallback(
    (fraction: number) => {
      if (!chapterPageCounts || metrics.effectiveLayout === "scroll") return;
      const target = resolvePageTargetFromFraction(
        fraction,
        chapterPageCounts,
        metrics.columnsPerSpread
      );
      setFootnotePopup(null);
      if (target.chapterIndex === chapterIndex) {
        setSpreadIndex(target.spreadIndex);
      } else {
        pendingPositionRef.current = { kind: "spread", index: target.spreadIndex };
        setSuppressTransformTransition(true);
        setSpreadIndex(target.spreadIndex);
        setChapterIndex(target.chapterIndex);
      }
    },
    [chapterIndex, chapterPageCounts, metrics.columnsPerSpread, metrics.effectiveLayout]
  );

  const fractionFromPointerEvent = (clientX: number): number => {
    const el = progressTrackRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  };

  const displayedBarPercent =
    isDraggingScrub && scrubFraction !== null
      ? scrubFraction * 100
      : overallPercent;

  const canGoPrev =
    metrics.effectiveLayout === "scroll"
      ? chapterIndex > 0
      : spreadIndex > 0 || chapterIndex > 0;
  const canGoNext =
    metrics.effectiveLayout === "scroll"
      ? chapterIndex < chapterCount - 1
      : spreadIndex < totalSpreads - 1 || chapterIndex < chapterCount - 1;

  const translateX = calculateSpreadTranslateX(spreadIndex, metrics);

  const proseTypographyStyle = useMemo(
    () => ({
      fontFamily: `${formatCssFontFamily(settings.fontFamily)}, var(--font-serif)`,
      fontSize: `${settings.fontSize}px`,
      lineHeight: settings.lineHeight,
    }),
    [settings.fontFamily, settings.fontSize, settings.lineHeight]
  );

  const columnDynamicStyle = useMemo(() => {
    if (metrics.effectiveLayout === "scroll") {
      return {
        ...proseTypographyStyle,
        ["--reflow-illustration-max-h" as string]: `${Math.max(320, metrics.viewportHeightPx - 48)}px`,
      };
    }
    return {
      ...proseTypographyStyle,
      height: `${metrics.viewportHeightPx}px`,
      columnWidth: `${metrics.columnWidthPx}px`,
      columnGap: `${metrics.columnGapPx}px`,
      transform: `translateX(${translateX}px)`,
      ["--reflow-illustration-max-h" as string]: `${Math.max(220, metrics.viewportHeightPx - 24)}px`,
    };
  }, [metrics, proseTypographyStyle, translateX]);

  const commitPickedRange = useCallback(
    (range: Range) => {
      const colEl = columnsRef.current;
      if (!manifest || !chapterPayload || !colEl) return;

      const clamped = clampRangeToVisibleSpread(colEl, range, spreadIndex, metrics);
      if (!clamped) return;

      const offsets = measureRangeCharOffsets(colEl, clamped);
      if (!offsets) return;

      const overlayRects = extractRangeOverlayRects(colEl, clamped, metrics, spreadIndex);
      const excerpt = formatBookmarkExcerpt(clamped.toString());
      const anchor =
        metrics.effectiveLayout === "scroll"
          ? formatAnchor(chapterIndex, offsets.startOffset, undefined, offsets.endOffset)
          : formatAnchor(
              chapterIndex,
              offsets.startOffset,
              { spreadIndex, totalSpreads },
              offsets.endOffset
            );

      let pageNum: number | null = null;
      if (exactPageInfo) {
        const firstRect = overlayRects[0];
        if (
          exactPageInfo.rightPage !== null &&
          firstRect &&
          firstRect.left >= metrics.columnWidthPx + metrics.columnGapPx / 2
        ) {
          pageNum = exactPageInfo.rightPage;
        } else {
          pageNum = exactPageInfo.leftPage;
        }
      }

      const locationLabel =
        displayChapterTitle && pageNum !== null
          ? `${displayChapterTitle} — Page ${pageNum}`
          : pageNum !== null
            ? `Page ${pageNum}`
            : displayChapterTitle || `Section ${chapterIndex + 1}`;

      setHoverRects([]);
      onBookmarkPicked?.({ anchor, excerpt, locationLabel });
    },
    [
      chapterIndex,
      chapterPayload,
      displayChapterTitle,
      exactPageInfo,
      manifest,
      metrics,
      onBookmarkPicked,
      spreadIndex,
      totalSpreads,
    ]
  );

  const handleProsePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!isPickingBookmark || !columnsRef.current) return;
      if ((event.buttons & 1) === 1) {
        setHoverRects([]);
        return;
      }
      const range = resolveTextRangeAtPoint(
        columnsRef.current,
        event.clientX,
        event.clientY,
        pickUnit,
        spreadIndex,
        metrics
      );
      setHoverRects(
        range
          ? extractRangeOverlayRects(columnsRef.current, range, metrics, spreadIndex)
          : []
      );
    },
    [isPickingBookmark, metrics, pickUnit, spreadIndex]
  );

  const handleProsePointerLeave = useCallback(() => {
    if (isPickingBookmark) {
      setHoverRects([]);
    }
  }, [isPickingBookmark]);

  const handleProsePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!isPickingBookmark || event.button !== 0) {
        pickPointerDownRef.current = null;
        return;
      }
      pickPointerDownRef.current = { x: event.clientX, y: event.clientY };
    },
    [isPickingBookmark]
  );

  const finishBookmarkPickPointerUp = useCallback(
    (clientX: number, clientY: number) => {
      const colEl = columnsRef.current;
      const downPos = pickPointerDownRef.current;
      pickPointerDownRef.current = null;
      if (!isPickingBookmark || !colEl || !downPos) return;

      const dragDist = Math.hypot(clientX - downPos.x, clientY - downPos.y);

      const sel = window.getSelection();
      if (
        dragDist >= 5 &&
        sel &&
        !sel.isCollapsed &&
        sel.rangeCount > 0 &&
        sel.anchorNode &&
        sel.focusNode &&
        (colEl.contains(sel.anchorNode) || colEl.contains(sel.focusNode))
      ) {
        const pickedRange = sel.getRangeAt(0).cloneRange();
        const colBounds = document.createRange();
        colBounds.selectNodeContents(colEl);
        if (pickedRange.compareBoundaryPoints(Range.START_TO_START, colBounds) < 0) {
          pickedRange.setStart(colBounds.startContainer, colBounds.startOffset);
        }
        if (pickedRange.compareBoundaryPoints(Range.END_TO_END, colBounds) > 0) {
          pickedRange.setEnd(colBounds.endContainer, colBounds.endOffset);
        }
        sel.removeAllRanges();
        commitPickedRange(pickedRange);
        return;
      }

      if (sel && !sel.isCollapsed) {
        sel.removeAllRanges();
      }

      const range = resolveTextRangeAtPoint(
        colEl,
        clientX,
        clientY,
        pickUnit,
        spreadIndex,
        metrics
      );
      if (range) {
        commitPickedRange(range);
      }
    },
    [commitPickedRange, isPickingBookmark, metrics, pickUnit, spreadIndex]
  );

  useEffect(() => {
    if (!isPickingBookmark) {
      pickPointerDownRef.current = null;
      return;
    }

    const onWindowPointerUp = (event: PointerEvent) => {
      if (event.button !== 0 || pickPointerDownRef.current === null) return;
      finishBookmarkPickPointerUp(event.clientX, event.clientY);
    };

    const onWindowPointerCancel = () => {
      pickPointerDownRef.current = null;
    };

    window.addEventListener("pointerup", onWindowPointerUp);
    window.addEventListener("pointercancel", onWindowPointerCancel);
    return () => {
      window.removeEventListener("pointerup", onWindowPointerUp);
      window.removeEventListener("pointercancel", onWindowPointerCancel);
    };
  }, [finishBookmarkPickPointerUp, isPickingBookmark]);

  const handleBookmarkWholePage = useCallback(() => {
    if (!manifest || !chapterPayload) return;
    const anchor =
      metrics.effectiveLayout === "scroll"
        ? formatAnchor(chapterIndex, currentCharOffsetRef.current)
        : formatAnchor(chapterIndex, currentCharOffsetRef.current, {
            spreadIndex,
            totalSpreads,
          });
    const pageNum = exactPageInfo ? exactPageInfo.leftPage : null;
    const locationLabel =
      displayChapterTitle && pageNum !== null
        ? `${displayChapterTitle} — Page ${pageNum}`
        : pageNum !== null
          ? `Page ${pageNum}`
          : displayChapterTitle || `Section ${chapterIndex + 1}`;
    setHoverRects([]);
    onBookmarkPicked?.({ anchor, excerpt: null, locationLabel });
  }, [
    chapterIndex,
    chapterPayload,
    displayChapterTitle,
    exactPageInfo,
    manifest,
    metrics.effectiveLayout,
    onBookmarkPicked,
    spreadIndex,
    totalSpreads,
  ]);

  const showLoadingOverlay =
    !errorMsg &&
    (loadingManifest || loadingChapter || (chapterCount > 0 && !isContentRevealed));
  const loadingOverlayLabel = initialLoadRef.current
    ? "Opening book..."
    : "Loading chapter...";

  return (
    <div
      className={`reflow-reader is-${metrics.effectiveLayout} ${
        isPickingBookmark ? "is-picking-bookmark" : ""
      }`}
      data-book-format={book.format}
    >
      {isPickingBookmark && (
        <div
          className="reflow-pick-bar"
          role="region"
          aria-label="Bookmark text selection mode"
        >
          <span className="reflow-pick-prompt">
            <Bookmark size={14} strokeWidth={1.75} aria-hidden="true" />
            Click the last read {pickUnit === "paragraph" ? "selection" : "sentence"} — or drag to select
          </span>
          <div className="reflow-pick-controls">
            <div className="reflow-pick-segmented" role="group" aria-label="Pick unit">
              <button
                type="button"
                className={`reflow-pick-seg-btn ${
                  pickUnit === "sentence" ? "is-active" : ""
                }`}
                onClick={() => setPickUnit("sentence")}
              >
                Sentence
              </button>
              <button
                type="button"
                className={`reflow-pick-seg-btn ${
                  pickUnit === "paragraph" ? "is-active" : ""
                }`}
                onClick={() => setPickUnit("paragraph")}
              >
                Selection
              </button>
            </div>
            <button
              type="button"
              className="reflow-pick-action-btn"
              onClick={handleBookmarkWholePage}
            >
              Whole Page
            </button>
            <button
              type="button"
              className="reflow-pick-action-btn"
              onClick={() => onCancelBookmarkPick?.()}
            >
              <X size={13} strokeWidth={1.75} aria-hidden="true" />
              Cancel
            </button>
          </div>
        </div>
      )}

      <div
        className={`reflow-stage-area ${
          metrics.effectiveLayout === "scroll" ? "is-scroll" : ""
        }`}
      >
        {metrics.effectiveLayout !== "scroll" && (
          <button
            type="button"
            className="reflow-outer-turn reflow-outer-turn-left"
            onClick={goPrev}
            disabled={!canGoPrev || showLoadingOverlay || Boolean(isPickingBookmark)}
            aria-label="Previous page"
            tabIndex={-1}
          />
        )}

        <article
          className={`reflow-book-sheet is-${requestedLayout}`}
          aria-label={bookDisplayTitle}
        >
          {/* Centered open-book headers with top-left & top-right exact page numbers (no total shown) */}
          <header
            className={`reflow-running-header is-${metrics.effectiveLayout} ${
              showLoadingOverlay ? "is-holding" : ""
            }`}
          >
            {metrics.effectiveLayout === "spread" ? (
              <>
                <div className="reflow-running-half">
                  <span className="reflow-page-num">
                    {exactPageInfo ? exactPageInfo.leftPage : ""}
                  </span>
                  <span className="reflow-running-title">{bookDisplayTitle}</span>
                  <span className="reflow-page-spacer" aria-hidden="true" />
                </div>
                <div className="reflow-running-half">
                  <span className="reflow-page-spacer" aria-hidden="true" />
                  <span className="reflow-running-chapter">{displayChapterTitle}</span>
                  <span className="reflow-page-num reflow-page-num-right">
                    {exactPageInfo && exactPageInfo.rightPage !== null
                      ? exactPageInfo.rightPage
                      : ""}
                  </span>
                </div>
              </>
            ) : metrics.effectiveLayout === "single" ? (
              <div className="reflow-running-half">
                <span className="reflow-page-spacer" aria-hidden="true" />
                <span className="reflow-running-title">
                  {displayChapterTitle || bookDisplayTitle}
                </span>
                <span className="reflow-page-num reflow-page-num-right">
                  {exactPageInfo ? exactPageInfo.leftPage : ""}
                </span>
              </div>
            ) : (
              <span className="reflow-running-title">
                {displayChapterTitle || bookDisplayTitle}
              </span>
            )}
          </header>

          {/* Subtle center spine crease in Open-Book Two-Page Spread mode */}
          {metrics.effectiveLayout === "spread" && (
            <div className="reflow-spine-crease" aria-hidden="true" />
          )}

          {metrics.effectiveLayout !== "scroll" && !errorMsg && chapterCount > 0 && (
            <button
              type="button"
              className="reflow-edge-turn reflow-edge-turn-left"
              onClick={goPrev}
              disabled={!canGoPrev || showLoadingOverlay || Boolean(isPickingBookmark)}
              aria-label="Previous page"
              tabIndex={-1}
            >
              <ChevronLeft size={18} strokeWidth={1.6} aria-hidden="true" />
            </button>
          )}

          {/* Reading canvas slot measured by ResizeObserver */}
          <div className="reflow-canvas-slot" ref={setStageSlotEl}>
            {errorMsg ? (
              <div className="reflow-state-message reflow-state-error">
                <strong>Unable to open book</strong>
                <span>{errorMsg}</span>
              </div>
            ) : !loadingManifest && chapterCount === 0 ? (
              <div className="reflow-state-message">
                This volume contains no readable chapters.
              </div>
            ) : (
              <>
                {chapterPayload &&
                chapterPayload.chapterIndex === chapterIndex &&
                !loadingChapter ? (
                  metrics.effectiveLayout === "scroll" ? (
                    <div
                      ref={scrollContainerRef}
                      className={`reflow-scroll-canvas olive-scroll ${
                        isContentRevealed ? "is-revealed" : "is-holding"
                      }`}
                      onScroll={handleScrollCanvas}
                    >
                      <div className="reflow-scroll-inner">
                        <div
                          ref={columnsRef}
                          className="reflow-prose reflow-scroll-prose"
                          style={columnDynamicStyle}
                          onClick={handleProseClick}
                          onPointerDown={handleProsePointerDown}
                          onPointerMove={handleProsePointerMove}
                          onPointerLeave={handleProsePointerLeave}
                          dangerouslySetInnerHTML={{ __html: sanitized.html }}
                        />
                        <div className="reflow-bookmark-layer" aria-hidden="true">
                          {savedBookmarkMarkers.map((marker) => {
                            const isFlashing = marker.anchor === flashingAnchor;
                            return (
                              <div key={marker.id}>
                                {marker.rects.map((r, i) => (
                                  <span
                                    key={i}
                                    className={`reflow-bookmark-rect ${
                                      isFlashing ? "is-flash" : ""
                                    }`}
                                    style={{
                                      left: `${r.left}px`,
                                      top: `${r.top}px`,
                                      width: `${r.width}px`,
                                      height: `${r.height}px`,
                                    }}
                                  />
                                ))}
                                {marker.firstRect && (
                                  <span
                                    className="reflow-bookmark-notch"
                                    style={{
                                      left: `${Math.max(0, marker.firstRect.left - 8)}px`,
                                      top: `${marker.firstRect.top}px`,
                                      height: `${marker.firstRect.height}px`,
                                    }}
                                  />
                                )}
                              </div>
                            );
                          })}
                          {isPickingBookmark &&
                            hoverRects.map((r, i) => (
                              <span
                                key={`hover-${i}`}
                                className="reflow-pick-hover-rect"
                                style={{
                                  left: `${r.left}px`,
                                  top: `${r.top}px`,
                                  width: `${r.width}px`,
                                  height: `${r.height}px`,
                                }}
                              />
                            ))}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div
                      className={`reflow-paginated-wrap ${
                        isContentRevealed ? "is-revealed" : "is-holding"
                      }`}
                    >
                      <div
                        ref={viewportRef}
                        className="reflow-viewport"
                        style={{
                          width: `${metrics.viewportWidthPx}px`,
                          height: `${metrics.viewportHeightPx}px`,
                        }}
                      >
                        <div
                          ref={columnsRef}
                          className={`reflow-prose reflow-columns ${
                            suppressTransformTransition ? "is-instant" : ""
                          }`}
                          style={columnDynamicStyle}
                          onClick={handleProseClick}
                          onPointerDown={handleProsePointerDown}
                          onPointerMove={handleProsePointerMove}
                          onPointerLeave={handleProsePointerLeave}
                          dangerouslySetInnerHTML={{ __html: sanitized.html }}
                        />
                        <div className="reflow-bookmark-layer" aria-hidden="true">
                          {savedBookmarkMarkers.map((marker) => {
                            const isFlashing = marker.anchor === flashingAnchor;
                            return (
                              <div key={marker.id}>
                                {marker.rects.map((r, i) => (
                                  <span
                                    key={i}
                                    className={`reflow-bookmark-rect ${
                                      isFlashing ? "is-flash" : ""
                                    }`}
                                    style={{
                                      left: `${r.left}px`,
                                      top: `${r.top}px`,
                                      width: `${r.width}px`,
                                      height: `${r.height}px`,
                                    }}
                                  />
                                ))}
                                {marker.firstRect && (
                                  <span
                                    className="reflow-bookmark-notch"
                                    style={{
                                      left: `${Math.max(0, marker.firstRect.left - 8)}px`,
                                      top: `${marker.firstRect.top}px`,
                                      height: `${marker.firstRect.height}px`,
                                    }}
                                  />
                                )}
                              </div>
                            );
                          })}
                          {isPickingBookmark &&
                            hoverRects.map((r, i) => (
                              <span
                                key={`hover-${i}`}
                                className="reflow-pick-hover-rect"
                                style={{
                                  left: `${r.left}px`,
                                  top: `${r.top}px`,
                                  width: `${r.width}px`,
                                  height: `${r.height}px`,
                                }}
                              />
                            ))}
                        </div>
                      </div>
                    </div>
                  )
                ) : null}

                <div
                  className={`reflow-loading-overlay ${
                    showLoadingOverlay ? "" : "is-hidden"
                  }`}
                  aria-live="polite"
                  aria-hidden={!showLoadingOverlay}
                >
                  <span>{loadingOverlayLabel}</span>
                  <div className="reflow-loading-bar" aria-hidden="true">
                    <div className="reflow-loading-bar-fill" />
                  </div>
                </div>
              </>
            )}
          </div>

          {metrics.effectiveLayout !== "scroll" && !errorMsg && chapterCount > 0 && (
            <button
              type="button"
              className="reflow-edge-turn reflow-edge-turn-right"
              onClick={goNext}
              disabled={!canGoNext || showLoadingOverlay || Boolean(isPickingBookmark)}
              aria-label="Next page"
              tabIndex={-1}
            >
              <ChevronRight size={18} strokeWidth={1.6} aria-hidden="true" />
            </button>
          )}
        </article>

        {metrics.effectiveLayout !== "scroll" && (
          <button
            type="button"
            className="reflow-outer-turn reflow-outer-turn-right"
            onClick={goNext}
            disabled={!canGoNext || showLoadingOverlay || Boolean(isPickingBookmark)}
            aria-label="Next page"
            tabIndex={-1}
          />
        )}
      </div>

      {/* Inline footnote popup overlay (never shifts or reflows reading text) */}
      {footnotePopup && (
        <aside
          className="reflow-footnote-popup"
          role="dialog"
          aria-label={`Footnote ${footnotePopup.label}`}
          style={{
            top: `${footnotePopup.top}px`,
            left: `${footnotePopup.left}px`,
          }}
        >
          <div className="reflow-footnote-header">
            <span className="reflow-footnote-title">
              <Info size={13} strokeWidth={1.75} aria-hidden="true" />
              Footnote {footnotePopup.label}
            </span>
            <button
              type="button"
              className="reflow-footnote-close"
              onClick={() => setFootnotePopup(null)}
              aria-label="Close footnote"
            >
              <X size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>
          <div
            className="reflow-footnote-body olive-scroll"
            onClick={handleFootnoteBodyClick}
            dangerouslySetInnerHTML={{ __html: footnotePopup.html }}
          />
        </aside>
      )}

      {/* Expandable hover + drag-to-scrub bottom progress bar */}
      <div
        ref={progressTrackRef}
        className={`reflow-progress-hit ${canScrub ? "is-scrubbable" : ""} ${
          isDraggingScrub ? "is-dragging" : ""
        }`}
        role="slider"
        aria-label="Reading progress scrubber"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={displayedBarPercent !== null ? Math.round(displayedBarPercent) : 0}
        tabIndex={canScrub ? 0 : -1}
        onPointerDown={(e) => {
          if (!canScrub || e.button !== 0) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          const frac = fractionFromPointerEvent(e.clientX);
          setIsDraggingScrub(true);
          setScrubFraction(frac);
          seekToFraction(frac);
        }}
        onPointerMove={(e) => {
          if (!canScrub) return;
          const frac = fractionFromPointerEvent(e.clientX);
          setScrubFraction(frac);
          if (isDraggingScrub) {
            seekToFraction(frac);
          }
        }}
        onPointerUp={(e) => {
          if (!isDraggingScrub) return;
          try {
            e.currentTarget.releasePointerCapture(e.pointerId);
          } catch {
            // Pointer capture may already be released.
          }
          const frac = fractionFromPointerEvent(e.clientX);
          seekToFraction(frac);
          setIsDraggingScrub(false);
        }}
        onPointerCancel={() => {
          setIsDraggingScrub(false);
          setScrubFraction(null);
        }}
        onPointerLeave={() => {
          if (!isDraggingScrub) {
            setScrubFraction(null);
          }
        }}
      >
        {scrubPreview && scrubFraction !== null && (
          <div
            className="reflow-scrub-tooltip"
            style={{
              left: `clamp(128px, ${scrubFraction * 100}%, calc(100% - 128px))`,
            }}
          >
            <span className="reflow-scrub-page">Page {scrubPreview.targetPage}</span>
            {scrubPreview.chapterTitle && (
              <span className="reflow-scrub-chapter">{scrubPreview.chapterTitle}</span>
            )}
          </div>
        )}
        <div className="reflow-progress-track">
          <div
            className="reflow-progress-fill"
            style={{
              width:
                displayedBarPercent !== null
                  ? `${Math.min(100, Math.max(0, displayedBarPercent))}%`
                  : "0%",
              opacity: !showLoadingOverlay && displayedBarPercent !== null ? 1 : 0,
            }}
          />
          {canScrub && displayedBarPercent !== null && (
            <div
              className="reflow-progress-thumb"
              style={{
                left: `${Math.min(100, Math.max(0, displayedBarPercent))}%`,
              }}
              aria-hidden="true"
            />
          )}
        </div>
      </div>
    </div>
  );
}
