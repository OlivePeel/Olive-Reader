import type { BookLayoutMode } from "../../types/olive";

export const SPREAD_COLLAPSE_WIDTH_PX = 680;
export const SPREAD_GUTTER_PX = 68;
export const SINGLE_COLUMN_GAP_PX = 48;

export interface BookAnchor {
  chapterIndex: number;
  charOffset: number;
  endCharOffset?: number;
  spreadIndex?: number;
  totalSpreads?: number;
}

export interface SpreadMetrics {
  requestedLayout: BookLayoutMode;
  effectiveLayout: BookLayoutMode;
  collapsedFromSpread: boolean;
  columnsPerSpread: 1 | 2;
  columnGapPx: number;
  columnWidthPx: number;
  viewportWidthPx: number;
  viewportHeightPx: number;
  spreadStridePx: number;
}

const ANCHOR_PATTERN =
  /^ch:(\d+)(?::off:(\d+))?(?::end:(\d+))?(?::sp:(\d+):(\d+))?$/;

/**
 * Format a stable position anchor (`ch:{idx}:off:{charOffset}`, optionally with
 * `:end:{endCharOffset}` and/or `:sp:{spreadIndex}:{totalSpreads}`).
 */
export function formatAnchor(
  chapterIndex: number,
  charOffset: number,
  spreadHint?: { spreadIndex: number; totalSpreads: number },
  endCharOffset?: number
): string {
  const safeChapter = Math.max(0, Math.floor(chapterIndex));
  const safeOffset = Math.max(0, Math.floor(charOffset));
  let anchor = `ch:${safeChapter}:off:${safeOffset}`;
  if (
    endCharOffset !== undefined &&
    Number.isFinite(endCharOffset) &&
    Math.floor(endCharOffset) > safeOffset
  ) {
    anchor += `:end:${Math.floor(endCharOffset)}`;
  }
  if (
    spreadHint &&
    Number.isFinite(spreadHint.spreadIndex) &&
    Number.isFinite(spreadHint.totalSpreads) &&
    Math.floor(spreadHint.totalSpreads) >= 1
  ) {
    const safeTotal = Math.floor(spreadHint.totalSpreads);
    const safeSpread = Math.min(Math.max(0, Math.floor(spreadHint.spreadIndex)), safeTotal - 1);
    anchor += `:sp:${safeSpread}:${safeTotal}`;
  }
  return anchor;
}

/**
 * Parse a persisted anchor string (`ch:{idx}:off:{charOffset}`, optionally with
 * `:end:{endCharOffset}` and/or `:sp:{spreadIndex}:{totalSpreads}`).
 */
export function parseAnchor(anchor: string | null | undefined): BookAnchor | null {
  if (!anchor) return null;
  const match = ANCHOR_PATTERN.exec(anchor.trim());
  if (!match) return null;
  const chapterIndex = Number.parseInt(match[1], 10);
  const charOffset = match[2] ? Number.parseInt(match[2], 10) : 0;
  if (!Number.isFinite(chapterIndex) || !Number.isFinite(charOffset)) {
    return null;
  }
  const result: BookAnchor = {
    chapterIndex: Math.max(0, chapterIndex),
    charOffset: Math.max(0, charOffset),
  };
  if (match[3] !== undefined) {
    const endCharOffset = Number.parseInt(match[3], 10);
    if (Number.isFinite(endCharOffset) && endCharOffset > result.charOffset) {
      result.endCharOffset = endCharOffset;
    }
  }
  if (match[4] !== undefined && match[5] !== undefined) {
    const spreadIndex = Number.parseInt(match[4], 10);
    const totalSpreads = Number.parseInt(match[5], 10);
    if (
      Number.isFinite(spreadIndex) &&
      Number.isFinite(totalSpreads) &&
      totalSpreads >= 1 &&
      spreadIndex >= 0
    ) {
      result.spreadIndex = Math.min(spreadIndex, totalSpreads - 1);
      result.totalSpreads = totalSpreads;
    }
  }
  return result;
}

/**
 * Calculate exact CSS multi-column dimensions for Open-Book Two-Page Spread,
 * Single Page, or Continuous Scroll modes. Automatically collapses two-page
 * spread to single page when the reading stage width is below
 * `SPREAD_COLLAPSE_WIDTH_PX`.
 */
export function calculateSpreadMetrics(
  requestedLayout: BookLayoutMode,
  availableWidthPx: number,
  availableHeightPx: number
): SpreadMetrics {
  const safeWidth = Math.max(280, Math.floor(availableWidthPx));
  const safeHeight = Math.max(240, Math.floor(availableHeightPx));

  if (requestedLayout === "scroll") {
    return {
      requestedLayout,
      effectiveLayout: "scroll",
      collapsedFromSpread: false,
      columnsPerSpread: 1,
      columnGapPx: 0,
      columnWidthPx: safeWidth,
      viewportWidthPx: safeWidth,
      viewportHeightPx: safeHeight,
      spreadStridePx: safeWidth,
    };
  }

  const collapsedFromSpread =
    requestedLayout === "spread" && safeWidth < SPREAD_COLLAPSE_WIDTH_PX;
  const effectiveLayout: BookLayoutMode =
    requestedLayout === "spread" && !collapsedFromSpread ? "spread" : "single";

  if (effectiveLayout === "spread") {
    const columnGapPx = SPREAD_GUTTER_PX;
    const columnWidthPx = Math.max(220, Math.floor((safeWidth - columnGapPx) / 2));
    // Exact integer viewport width eliminates subpixel drift across long chapters.
    const viewportWidthPx = columnWidthPx * 2 + columnGapPx;
    const spreadStridePx = viewportWidthPx + columnGapPx;
    return {
      requestedLayout,
      effectiveLayout,
      collapsedFromSpread: false,
      columnsPerSpread: 2,
      columnGapPx,
      columnWidthPx,
      viewportWidthPx,
      viewportHeightPx: safeHeight,
      spreadStridePx,
    };
  }

  const columnGapPx = SINGLE_COLUMN_GAP_PX;
  const columnWidthPx = safeWidth;
  const viewportWidthPx = columnWidthPx;
  const spreadStridePx = columnWidthPx + columnGapPx;

  return {
    requestedLayout,
    effectiveLayout,
    collapsedFromSpread,
    columnsPerSpread: 1,
    columnGapPx,
    columnWidthPx,
    viewportWidthPx,
    viewportHeightPx: safeHeight,
    spreadStridePx,
  };
}

/**
 * Compute total rendered CSS columns from an element's `scrollWidth`.
 */
export function calculateTotalColumns(
  scrollWidthPx: number,
  metrics: SpreadMetrics
): number {
  if (metrics.effectiveLayout === "scroll") {
    return 1;
  }
  const unit = metrics.columnWidthPx + metrics.columnGapPx;
  if (unit <= 0) return 1;
  if (scrollWidthPx <= metrics.viewportWidthPx + 4) {
    // Fits within the first spread; check whether it spills into the 2nd column of spread 0.
    if (
      metrics.columnsPerSpread === 2 &&
      scrollWidthPx > metrics.columnWidthPx + 4
    ) {
      return 2;
    }
    return 1;
  }
  return Math.max(1, Math.round((scrollWidthPx + metrics.columnGapPx) / unit));
}

/**
 * Measure total rendered CSS columns on a live DOM multi-column container.
 * In 2-column spread mode, `colEl.scrollWidth` always fills the viewport width
 * even for 1-column chapters (covers, illustrations, short notes), so inspect
 * actual rendered bounding rects before reporting 2 columns.
 */
export function measureRenderedColumns(
  colEl: HTMLElement,
  metrics: SpreadMetrics
): number {
  if (metrics.effectiveLayout === "scroll") {
    return 1;
  }
  const scrollW = colEl.scrollWidth;
  if (metrics.columnsPerSpread === 2 && scrollW <= metrics.viewportWidthPx + 4) {
    const colRect = colEl.getBoundingClientRect();
    const threshold = metrics.columnWidthPx + 4;
    if (typeof document !== "undefined") {
      const range = document.createRange();
      const children = colEl.children;
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];
        const rects = child.getClientRects();
        for (let j = 0; j < rects.length; j += 1) {
          const r = rects[j];
          if ((r.width > 0 || r.height > 0) && r.right - colRect.left > threshold) {
            return 2;
          }
        }
      }
      const walker = document.createTreeWalker(colEl, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode() as Text | null;
      while (node) {
        if (node.textContent && node.textContent.trim().length > 0) {
          range.selectNodeContents(node);
          const rects = range.getClientRects();
          for (let j = 0; j < rects.length; j += 1) {
            const r = rects[j];
            if ((r.width > 0 || r.height > 0) && r.right - colRect.left > threshold) {
              return 2;
            }
          }
        }
        node = walker.nextNode() as Text | null;
      }
    }
    return 1;
  }
  return calculateTotalColumns(scrollW, metrics);
}

/**
 * Compute total navigable spreads for a chapter in paginated mode.
 */
export function calculateTotalSpreads(
  scrollWidthPx: number,
  metrics: SpreadMetrics
): number {
  if (metrics.effectiveLayout === "scroll") {
    return 1;
  }
  const totalColumns = calculateTotalColumns(scrollWidthPx, metrics);
  return Math.max(1, Math.ceil(totalColumns / metrics.columnsPerSpread));
}

/**
 * Compute the exact horizontal `translateX` offset (in pixels, <= 0) for a
 * given zero-based `spreadIndex`.
 */
export function calculateSpreadTranslateX(
  spreadIndex: number,
  metrics: SpreadMetrics
): number {
  if (metrics.effectiveLayout === "scroll") {
    return 0;
  }
  return -Math.max(0, Math.floor(spreadIndex)) * metrics.spreadStridePx;
}

/**
 * Compute smooth whole-book completion percentage weighted by each spine
 * item's uncompressed content size so short front-matter sections never cause
 * the progress bar to jump unevenly.
 */
export function calculateWeightedBookProgressPercent(
  chapterIndex: number,
  chapterWeights: ReadonlyArray<number>,
  chapterFraction: number
): number {
  if (chapterWeights.length === 0) return 0;
  let totalWeight = 0;
  let priorWeight = 0;
  const safeChapter = Math.min(Math.max(0, chapterIndex), chapterWeights.length - 1);

  for (let i = 0; i < chapterWeights.length; i += 1) {
    const w = Number.isFinite(chapterWeights[i]) && chapterWeights[i] > 0 ? chapterWeights[i] : 1;
    totalWeight += w;
    if (i < safeChapter) {
      priorWeight += w;
    }
  }

  if (totalWeight <= 0) return 0;
  const currentRaw = chapterWeights[safeChapter];
  const currentWeight = Number.isFinite(currentRaw) && currentRaw > 0 ? currentRaw : 1;
  const clampedFrac = Math.min(1, Math.max(0, chapterFraction));
  const completed = priorWeight + currentWeight * clampedFrac;
  const pct = (completed / totalWeight) * 100;
  return Math.round(Math.min(100, Math.max(0, pct)) * 10) / 10;
}

// =========================================================================
// Portable Page-Map Cache (stored inside WebView2 ./data/webview/ localStorage)
// =========================================================================

const PAGE_MAP_STORAGE_KEY = "olivereader:page-maps:v1";
const MAX_CACHED_PAGE_MAPS = 30;

export interface ExactBookPageInfo {
  leftPage: number;
  rightPage: number | null;
  currentEndPage: number;
  totalPages: number;
  progressPercent: number;
}

export function buildPageMapCacheKey(
  bookId: number,
  effectiveLayout: BookLayoutMode,
  metrics: SpreadMetrics,
  fontFamily: string,
  fontSize: number,
  lineHeight: number
): string {
  // Bucket viewport dimensions slightly (to nearest 4px) so trivial sub-pixel jitter hits cache.
  const vw = Math.round(metrics.viewportWidthPx / 4) * 4;
  const vh = Math.round(metrics.viewportHeightPx / 4) * 4;
  return [
    bookId,
    effectiveLayout,
    metrics.columnsPerSpread,
    vw,
    vh,
    fontFamily.trim().toLowerCase(),
    Math.round(fontSize * 10),
    Math.round(lineHeight * 100),
  ].join("|");
}

export function loadCachedPageMap(
  cacheKey: string,
  expectedChapterCount: number
): number[] | null {
  if (expectedChapterCount <= 0 || typeof localStorage === "undefined") {
    return null;
  }
  try {
    const raw = localStorage.getItem(PAGE_MAP_STORAGE_KEY);
    if (!raw) return null;
    const store = JSON.parse(raw) as Record<string, { ts: number; counts: number[] }>;
    const entry = store[cacheKey];
    if (!entry || !Array.isArray(entry.counts) || entry.counts.length !== expectedChapterCount) {
      return null;
    }
    return entry.counts.map((n) => (Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1));
  } catch {
    return null;
  }
}

export function saveCachedPageMap(cacheKey: string, counts: ReadonlyArray<number>): void {
  if (counts.length === 0 || typeof localStorage === "undefined") {
    return;
  }
  try {
    const raw = localStorage.getItem(PAGE_MAP_STORAGE_KEY);
    const store: Record<string, { ts: number; counts: number[] }> = raw
      ? (JSON.parse(raw) as Record<string, { ts: number; counts: number[] }>)
      : {};
    store[cacheKey] = {
      ts: Date.now(),
      counts: counts.map((n) => (Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1)),
    };

    const keys = Object.keys(store);
    if (keys.length > MAX_CACHED_PAGE_MAPS) {
      keys.sort((a, b) => (store[a]?.ts ?? 0) - (store[b]?.ts ?? 0));
      const removeCount = keys.length - MAX_CACHED_PAGE_MAPS;
      for (let i = 0; i < removeCount; i += 1) {
        delete store[keys[i]];
      }
    }

    localStorage.setItem(PAGE_MAP_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Ignore quota or storage restriction failures cleanly.
  }
}

/**
 * Compute exact rendered page numbers for the current spread (left & right page)
 * and overall progress percentage across the entire book.
 */
export function computeExactBookPageInfo(
  chapterIndex: number,
  chapterPageCounts: ReadonlyArray<number>,
  currentChapterColumns: number,
  spreadIndex: number,
  columnsPerSpread: 1 | 2
): ExactBookPageInfo {
  const safeLiveCols = Math.max(1, Math.floor(currentChapterColumns));
  let pagesBefore = 0;
  let totalPages = 0;

  for (let i = 0; i < chapterPageCounts.length; i += 1) {
    const cols = i === chapterIndex ? safeLiveCols : Math.max(1, Math.floor(chapterPageCounts[i] ?? 1));
    totalPages += cols;
    if (i < chapterIndex) {
      pagesBefore += cols;
    }
  }

  const safeTotal = Math.max(1, totalPages);
  const safeSpread = Math.max(0, Math.floor(spreadIndex));
  const localLeft = Math.min(safeSpread * columnsPerSpread + 1, safeLiveCols);
  const leftPage = Math.min(safeTotal, pagesBefore + localLeft);
  const hasRight = columnsPerSpread === 2 && localLeft + 1 <= safeLiveCols;
  const rightPage = hasRight ? Math.min(safeTotal, leftPage + 1) : null;
  const currentEndPage = rightPage ?? leftPage;
  const pct = Math.round(Math.min(100, Math.max(0, (currentEndPage / safeTotal) * 100)) * 10) / 10;

  return {
    leftPage,
    rightPage,
    currentEndPage,
    totalPages: safeTotal,
    progressPercent: pct,
  };
}

export interface ScrubPageTarget {
  targetPage: number;
  totalPages: number;
  chapterIndex: number;
  spreadIndex: number;
}

/**
 * Map a normalized horizontal scrub fraction (`0..1`) onto the exact
 * `(chapterIndex, spreadIndex)` matching the cached rendered page map.
 */
export function resolvePageTargetFromFraction(
  fraction: number,
  chapterPageCounts: ReadonlyArray<number>,
  columnsPerSpread: 1 | 2
): ScrubPageTarget {
  let totalPages = 0;
  for (let i = 0; i < chapterPageCounts.length; i += 1) {
    totalPages += Math.max(1, Math.floor(chapterPageCounts[i] ?? 1));
  }
  const safeTotal = Math.max(1, totalPages);
  const clampedFrac = Math.min(1, Math.max(0, fraction));
  const targetPage = Math.max(
    1,
    Math.min(safeTotal, Math.round(clampedFrac * (safeTotal - 1)) + 1)
  );

  let remaining = targetPage - 1;
  for (let i = 0; i < chapterPageCounts.length; i += 1) {
    const cols = Math.max(1, Math.floor(chapterPageCounts[i] ?? 1));
    if (remaining < cols || i === chapterPageCounts.length - 1) {
      const localCol = Math.min(remaining, Math.max(0, cols - 1));
      const spreadIndex = Math.floor(localCol / columnsPerSpread);
      return {
        targetPage,
        totalPages: safeTotal,
        chapterIndex: i,
        spreadIndex,
      };
    }
    remaining -= cols;
  }

  return {
    targetPage: 1,
    totalPages: safeTotal,
    chapterIndex: 0,
    spreadIndex: 0,
  };
}

/**
 * Map a character offset inside a chapter to an estimated spread index when
 * direct DOM rect lookup is unavailable.
 */
export function estimateSpreadForCharOffset(
  totalChars: number,
  charOffset: number,
  totalSpreads: number
): number {
  if (totalSpreads <= 1 || totalChars <= 0) return 0;
  const ratio = Math.min(1, Math.max(0, charOffset / totalChars));
  return Math.min(totalSpreads - 1, Math.floor(ratio * totalSpreads));
}

/**
 * Estimate a chapter character offset corresponding to a given spread index.
 */
export function estimateCharOffsetForSpread(
  totalChars: number,
  spreadIndex: number,
  totalSpreads: number
): number {
  if (totalChars <= 0 || totalSpreads <= 1) return 0;
  const clampedSpread = Math.min(Math.max(0, spreadIndex), totalSpreads - 1);
  return Math.floor((clampedSpread / totalSpreads) * totalChars);
}

function advanceNormalizedCharCount(
  text: string,
  startCount: number,
  startPrevWasSpace: boolean,
  endIndex?: number
): { count: number; prevWasSpace: boolean } {
  const limit = endIndex === undefined ? text.length : Math.min(text.length, Math.max(0, endIndex));
  let count = startCount;
  let prevWasSpace = startPrevWasSpace;
  for (let i = 0; i < limit; i += 1) {
    const isSpace = /\s/.test(text[i]);
    if (isSpace) {
      if (!prevWasSpace) {
        count += 1;
        prevWasSpace = true;
      }
    } else {
      count += 1;
      prevWasSpace = false;
    }
  }
  return { count, prevWasSpace };
}

const BLOCK_BOUNDARY_TAGS = new Set([
  "p",
  "div",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "pre",
  "tr",
  "dt",
  "dd",
  "section",
  "article",
  "aside",
  "header",
  "footer",
  "figure",
  "figcaption",
]);

function getNearestBlockAncestor(node: Node, root: HTMLElement): Element {
  let el: Element | null = node.parentElement;
  while (el && el !== root) {
    if (BLOCK_BOUNDARY_TAGS.has(el.tagName.toLowerCase())) {
      return el;
    }
    el = el.parentElement;
  }
  return root;
}

/**
 * Resolve a normalized character offset back to the corresponding DOM `Text`
 * node and offset inside `root` (matching backend block-separator whitespace).
 */
export function findNodeForCharOffset(
  root: HTMLElement,
  charOffset: number
): { node: Text; offset: number } | null {
  const target = Math.max(0, Math.floor(charOffset));
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let normalizedCount = 0;
  let prevWasSpace = true;
  let prevBlock: Element | null = null;
  let lastTextNode: Text | null = null;

  let current = walker.nextNode() as Text | null;
  while (current) {
    const block = getNearestBlockAncestor(current, root);
    if (prevBlock !== null && block !== prevBlock && !prevWasSpace) {
      if (normalizedCount >= target) {
        return { node: current, offset: 0 };
      }
      normalizedCount += 1;
      prevWasSpace = true;
    }
    prevBlock = block;

    lastTextNode = current;
    const raw = current.textContent ?? "";
    for (let i = 0; i < raw.length; i += 1) {
      const isSpace = /\s/.test(raw[i]);
      if (isSpace) {
        if (!prevWasSpace) {
          if (normalizedCount >= target) {
            return { node: current, offset: i };
          }
          normalizedCount += 1;
          prevWasSpace = true;
        }
      } else {
        if (normalizedCount >= target) {
          return { node: current, offset: i };
        }
        normalizedCount += 1;
        prevWasSpace = false;
      }
    }
    current = walker.nextNode() as Text | null;
  }

  if (lastTextNode) {
    return { node: lastTextNode, offset: (lastTextNode.textContent ?? "").length };
  }
  return null;
}

/**
 * Return the `[start, end)` character slice of `textNode` that falls inside `range`,
 * handling both boundary equality (`Range.comparePoint` returns `0` on boundaries)
 * and element-container ranges accurately.
 */
export function getIntersectingTextSpan(
  range: Range,
  textNode: Text
): { start: number; end: number } | null {
  const len = (textNode.textContent ?? "").length;
  if (len === 0 || !range.intersectsNode(textNode)) {
    return null;
  }
  if (textNode === range.startContainer && textNode === range.endContainer) {
    const start = Math.max(0, Math.min(len, range.startOffset));
    const end = Math.max(0, Math.min(len, range.endOffset));
    return end > start ? { start, end } : null;
  }
  if (textNode === range.startContainer) {
    const start = Math.max(0, Math.min(len, range.startOffset));
    return len > start ? { start, end: len } : null;
  }
  if (textNode === range.endContainer) {
    const end = Math.max(0, Math.min(len, range.endOffset));
    return end > 0 ? { start: 0, end } : null;
  }
  if (range.comparePoint(textNode, 0) > 0 || range.comparePoint(textNode, len) < 0) {
    return null;
  }
  return { start: 0, end: len };
}

/**
 * Measure normalized `[startOffset, endOffset]` character offsets inside `root`
 * for an arbitrary DOM `Range`, matching block-boundary and collapsed-whitespace
 * rules used by `findNodeForCharOffset`.
 */
export function measureRangeCharOffsets(
  root: HTMLElement,
  range: Range
): { startOffset: number; endOffset: number } | null {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let normalizedCount = 0;
  let prevWasSpace = true;
  let prevBlock: Element | null = null;
  let startOffset: number | null = null;
  let endOffset: number | null = null;

  let current = walker.nextNode() as Text | null;
  while (current) {
    const block = getNearestBlockAncestor(current, root);
    if (prevBlock !== null && block !== prevBlock && !prevWasSpace) {
      normalizedCount += 1;
      prevWasSpace = true;
    }
    prevBlock = block;

    const raw = current.textContent ?? "";
    const span = getIntersectingTextSpan(range, current);
    const intersects = span !== null;
    const localStart = span?.start ?? 0;
    const localEnd = span?.end ?? 0;

    for (let i = 0; i < raw.length; i += 1) {
      const isSpace = /\s/.test(raw[i]);
      const inside = intersects && i >= localStart && i < localEnd;
      if (isSpace) {
        if (!prevWasSpace) {
          normalizedCount += 1;
          prevWasSpace = true;
        }
      } else {
        if (inside && startOffset === null) {
          startOffset = normalizedCount;
        }
        normalizedCount += 1;
        prevWasSpace = false;
        if (inside) {
          endOffset = normalizedCount;
        }
      }
    }

    current = walker.nextNode() as Text | null;
  }

  if (startOffset !== null && endOffset !== null && endOffset > startOffset) {
    return { startOffset, endOffset };
  }
  return null;
}

/**
 * Create a DOM `Range` spanning normalized character offsets `[startOffset, endOffset]`
 * inside `root`, matching `measureRangeCharOffsets` and `findNodeForCharOffset`.
 */
export function createCharRangeForSpan(
  root: HTMLElement,
  startOffset: number,
  endOffset: number
): Range | null {
  const safeStart = Math.max(0, Math.floor(startOffset));
  const safeEnd = Math.floor(endOffset);
  if (!Number.isFinite(safeStart) || !Number.isFinite(safeEnd) || safeEnd <= safeStart) {
    return null;
  }

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let normalizedCount = 0;
  let prevWasSpace = true;
  let prevBlock: Element | null = null;
  let startPos: { node: Text; offset: number } | null = null;
  let endPos: { node: Text; offset: number } | null = null;
  let lastNonEmptyText: Text | null = null;

  let current = walker.nextNode() as Text | null;
  while (current) {
    const block = getNearestBlockAncestor(current, root);
    if (prevBlock !== null && block !== prevBlock && !prevWasSpace) {
      normalizedCount += 1;
      prevWasSpace = true;
    }
    prevBlock = block;

    const raw = current.textContent ?? "";
    if (raw.length > 0) {
      lastNonEmptyText = current;
    }

    for (let i = 0; i < raw.length; i += 1) {
      const isSpace = /\s/.test(raw[i]);
      if (isSpace) {
        if (!prevWasSpace) {
          normalizedCount += 1;
          prevWasSpace = true;
        }
      } else {
        if (startPos === null && normalizedCount >= safeStart) {
          startPos = { node: current, offset: i };
        }
        normalizedCount += 1;
        prevWasSpace = false;
        if (startPos !== null && normalizedCount >= safeEnd) {
          endPos = { node: current, offset: i + 1 };
          break;
        }
      }
    }

    if (endPos !== null) {
      break;
    }
    current = walker.nextNode() as Text | null;
  }

  if (startPos === null) {
    return null;
  }
  if (endPos === null && lastNonEmptyText) {
    endPos = {
      node: lastNonEmptyText,
      offset: (lastNonEmptyText.textContent ?? "").length,
    };
  }
  if (endPos === null) {
    return null;
  }

  const range = document.createRange();
  range.setStart(startPos.node, startPos.offset);
  range.setEnd(endPos.node, endPos.offset);
  return range;
}

/**
 * Create a non-collapsed 1-character `Range` at the first visible non-whitespace
 * character at or after `charOffset` so Chromium/WebView2 reports exact column
 * geometry instead of a collapsed boundary rect.
 */
export function createCharRangeForOffset(
  root: HTMLElement,
  charOffset: number
): Range | null {
  const located = findNodeForCharOffset(root, charOffset);
  if (!located) return null;

  const startRaw = located.node.textContent ?? "";
  for (let i = Math.max(0, located.offset); i < startRaw.length; i += 1) {
    if (!/\s/.test(startRaw[i])) {
      const range = document.createRange();
      range.setStart(located.node, i);
      range.setEnd(located.node, i + 1);
      return range;
    }
  }

  // Advance into subsequent text nodes to find the next visible glyph.
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let pastStart = false;
  let current = walker.nextNode() as Text | null;
  while (current) {
    if (pastStart) {
      const raw = current.textContent ?? "";
      for (let i = 0; i < raw.length; i += 1) {
        if (!/\s/.test(raw[i])) {
          const range = document.createRange();
          range.setStart(current, i);
          range.setEnd(current, i + 1);
          return range;
        }
      }
    } else if (current === located.node) {
      pastStart = true;
    }
    current = walker.nextNode() as Text | null;
  }

  const fallback = document.createRange();
  fallback.setStart(located.node, Math.min(located.offset, startRaw.length));
  fallback.collapse(true);
  return fallback;
}

function getFirstVisibleRect(target: Element | Range): DOMRect | null {
  const rects = target.getClientRects();
  for (let i = 0; i < rects.length; i += 1) {
    const r = rects[i];
    if (r.width > 0 || r.height > 0) {
      return r;
    }
  }
  const bounding = target.getBoundingClientRect();
  if (bounding.width === 0 && bounding.height === 0 && bounding.left === 0) {
    return null;
  }
  return bounding;
}

/**
 * Determine which zero-based spread contains a given DOM element or `Range`
 * inside a CSS multi-column container. Works regardless of current `translateX`.
 */
export function measureTargetSpreadIndex(
  columnsEl: HTMLElement,
  target: Element | Range,
  metrics: SpreadMetrics,
  totalSpreads: number
): number {
  if (metrics.effectiveLayout === "scroll" || totalSpreads <= 1) {
    return 0;
  }

  const columnsRect = columnsEl.getBoundingClientRect();
  const targetRect = getFirstVisibleRect(target);
  if (!targetRect) {
    return 0;
  }

  const relLeft = targetRect.left - columnsRect.left;
  const colUnit = metrics.columnWidthPx + metrics.columnGapPx;
  if (colUnit <= 0) return 0;

  const colIndex = Math.max(0, Math.floor((relLeft + 2) / colUnit));
  const spreadIndex = Math.floor(colIndex / metrics.columnsPerSpread);
  return Math.min(Math.max(0, spreadIndex), totalSpreads - 1);
}

/**
 * Resolve the spread containing `charOffset` using a non-collapsed visible
 * character range when available.
 */
export function measureCharOffsetSpreadIndex(
  columnsEl: HTMLElement,
  charOffset: number,
  metrics: SpreadMetrics,
  totalSpreads: number
): number | null {
  const range = createCharRangeForOffset(columnsEl, charOffset);
  if (!range) return null;
  return measureTargetSpreadIndex(columnsEl, range, metrics, totalSpreads);
}

/**
 * Find the normalized character offset of the first visible character rendered
 * on `spreadIndex` inside a CSS multi-column container. Returns `null` when
 * the spread holds no text (e.g. an illustration-only spread) or in scroll mode.
 */
export function findFirstCharOffsetForSpread(
  columnsEl: HTMLElement,
  spreadIndex: number,
  metrics: SpreadMetrics
): number | null {
  if (metrics.effectiveLayout === "scroll") {
    return null;
  }
  const safeSpread = Math.max(0, Math.floor(spreadIndex));
  if (safeSpread === 0) {
    return 0;
  }

  const colUnit = metrics.columnWidthPx + metrics.columnGapPx;
  if (colUnit <= 0) return null;

  const columnsRect = columnsEl.getBoundingClientRect();
  const targetLeftCol = safeSpread * metrics.columnsPerSpread;
  const targetEndCol = targetLeftCol + metrics.columnsPerSpread;
  const spreadLeftPx = safeSpread * metrics.spreadStridePx;

  const walker = document.createTreeWalker(columnsEl, NodeFilter.SHOW_TEXT);
  const probeRange = document.createRange();
  let normalizedCount = 0;
  let prevWasSpace = true;
  let prevBlock: Element | null = null;

  let current = walker.nextNode() as Text | null;
  while (current) {
    const block = getNearestBlockAncestor(current, columnsEl);
    if (prevBlock !== null && block !== prevBlock && !prevWasSpace) {
      normalizedCount += 1;
      prevWasSpace = true;
    }
    prevBlock = block;

    const raw = current.textContent ?? "";
    const nodeStartCount = normalizedCount;
    const nodeStartPrevSpace = prevWasSpace;

    if (raw.trim().length > 0) {
      probeRange.setStart(current, 0);
      probeRange.setEnd(current, raw.length);
      const nodeRects = probeRange.getClientRects();
      let maxRight = -Infinity;
      for (let i = 0; i < nodeRects.length; i += 1) {
        const right = nodeRects[i].right - columnsRect.left;
        if (right > maxRight) {
          maxRight = right;
        }
      }

      if (maxRight > spreadLeftPx + 1) {
        let lo = 0;
        let hi = raw.length - 1;
        let bestIdx = -1;
        let bestCol = Infinity;

        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          let probe = mid;
          while (probe <= hi && /\s/.test(raw[probe])) {
            probe += 1;
          }
          if (probe > hi) {
            hi = mid - 1;
            continue;
          }

          probeRange.setStart(current, probe);
          probeRange.setEnd(current, probe + 1);
          const charRect = getFirstVisibleRect(probeRange);
          if (!charRect) {
            lo = probe + 1;
            continue;
          }

          const relLeft = charRect.left - columnsRect.left;
          const probeCol = Math.max(0, Math.floor((relLeft + 2) / colUnit));
          if (probeCol >= targetLeftCol) {
            bestIdx = probe;
            bestCol = probeCol;
            hi = mid - 1;
          } else {
            lo = probe + 1;
          }
        }

        if (bestIdx >= 0) {
          if (bestCol < targetEndCol) {
            return advanceNormalizedCharCount(
              raw,
              nodeStartCount,
              nodeStartPrevSpace,
              bestIdx
            ).count;
          }
          return null;
        }
      }
    }

    const next = advanceNormalizedCharCount(raw, nodeStartCount, nodeStartPrevSpace);
    normalizedCount = next.count;
    prevWasSpace = next.prevWasSpace;
    current = walker.nextNode() as Text | null;
  }

  return null;
}
