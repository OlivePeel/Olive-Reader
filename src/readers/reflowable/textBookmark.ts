import {
  calculateSpreadTranslateX,
  getIntersectingTextSpan,
  type SpreadMetrics,
} from "./paginator";

export type BookmarkPickUnit = "paragraph" | "sentence";

export interface OverlayRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PickedRangeGeometry {
  range: Range;
  rects: OverlayRect[];
}

interface TextSegmentEntry {
  node: Text;
  start: number;
  end: number;
}

interface SegmenterLike {
  segment(input: string): Iterable<{ segment: string; index: number }>;
}

type IntlWithSegmenter = typeof Intl & {
  Segmenter?: new (
    locales?: string | string[],
    options?: { granularity: "grapheme" | "word" | "sentence" }
  ) => SegmenterLike;
};

type DocumentWithCaretPosition = Document & {
  caretPositionFromPoint?: (
    x: number,
    y: number
  ) => { offsetNode: Node; offset: number } | null;
};

const SEMANTIC_BLOCK_TAGS = new Set([
  "p",
  "li",
  "blockquote",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "pre",
  "dt",
  "dd",
  "figcaption",
]);

const CHILD_BLOCK_SELECTOR = "p, li, blockquote, h1, h2, h3, h4, h5, h6, div";
const FALLBACK_SENTENCE_RE = /[^.!?。！？\n]+(?:[.!?。！？]+["'”’)\]]*|$)/g;

/**
 * Resolve the DOM caret `(node, offset)` under a viewport coordinate,
 * supporting both Chromium's `caretRangeFromPoint` and standard `caretPositionFromPoint`.
 */
export function resolveCaretAtPoint(
  clientX: number,
  clientY: number
): { node: Node; offset: number } | null {
  if (typeof document === "undefined") return null;

  if (typeof document.caretRangeFromPoint === "function") {
    const range = document.caretRangeFromPoint(clientX, clientY);
    if (range) {
      return { node: range.startContainer, offset: range.startOffset };
    }
  }

  const docPos = document as DocumentWithCaretPosition;
  if (typeof docPos.caretPositionFromPoint === "function") {
    const pos = docPos.caretPositionFromPoint(clientX, clientY);
    if (pos) {
      return { node: pos.offsetNode, offset: pos.offset };
    }
  }

  return null;
}

/**
 * Find the nearest readable paragraph/block container inside `root` for `node`,
 * ignoring hidden inline footnote asides.
 */
export function findReadableBlockElement(
  node: Node,
  root: HTMLElement
): HTMLElement | null {
  const startEl =
    node instanceof HTMLElement ? node : node.parentElement;
  if (!startEl || !root.contains(startEl)) {
    return null;
  }
  if (startEl.closest("aside[data-olive-aside-footnote='true']")) {
    return null;
  }

  // First pass: prefer semantic text blocks.
  let cur: HTMLElement | null = startEl;
  while (cur && cur !== root) {
    if (SEMANTIC_BLOCK_TAGS.has(cur.tagName.toLowerCase())) {
      return cur;
    }
    cur = cur.parentElement;
  }

  // Second pass: EPUBs that use <div> as paragraphs.
  cur = startEl;
  while (cur && cur !== root) {
    if (
      cur.tagName.toLowerCase() === "div" &&
      !cur.querySelector(CHILD_BLOCK_SELECTOR)
    ) {
      return cur;
    }
    cur = cur.parentElement;
  }

  // Final fallback: nearest element inside root (not root itself) or root.
  if (startEl !== root) {
    return startEl;
  }
  return root;
}

/**
 * Collect contiguous text node segments inside `blockEl`, skipping hidden footnote asides.
 */
export function collectBlockTextSegments(blockEl: HTMLElement): {
  fullText: string;
  segments: TextSegmentEntry[];
} {
  const segments: TextSegmentEntry[] = [];
  let fullText = "";

  const visit = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const raw = node.textContent ?? "";
      if (raw.length > 0) {
        const start = fullText.length;
        fullText += raw;
        segments.push({ node: node as Text, start, end: fullText.length });
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return;
    }
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (
      tag === "aside" &&
      el.getAttribute("data-olive-aside-footnote") === "true"
    ) {
      return;
    }
    if (tag === "br") {
      if (fullText.length > 0 && !fullText.endsWith("\n")) {
        fullText += "\n";
      }
      return;
    }
    for (let i = 0; i < el.childNodes.length; i += 1) {
      visit(el.childNodes[i]);
    }
  };

  visit(blockEl);
  return { fullText, segments };
}

/**
 * Map a trimmed `[startIdx, endIdx]` character span over `segments` into a DOM `Range`.
 */
export function buildRangeFromBlockSpan(
  segments: ReadonlyArray<TextSegmentEntry>,
  startIdx: number,
  endIdx: number,
  fullTextOverride?: string
): Range | null {
  if (segments.length === 0) return null;
  // Rebuild full text preserving any synthetic separators (e.g. `\n` from `<br>`).
  let full = "";
  if (fullTextOverride !== undefined) {
    full = fullTextOverride;
  } else {
    for (const seg of segments) {
      if (seg.start > full.length) {
        full += "\n".repeat(seg.start - full.length);
      }
      full += seg.node.textContent ?? "";
    }
  }
  const maxLen = Math.max(full.length, segments[segments.length - 1].end);
  let safeStart = Math.max(0, Math.min(maxLen, startIdx));
  let safeEnd = Math.max(0, Math.min(maxLen, endIdx));
  if (safeEnd <= safeStart) return null;

  while (safeStart < safeEnd && /\s/.test(full[safeStart])) {
    safeStart += 1;
  }
  while (safeEnd > safeStart && /\s/.test(full[safeEnd - 1])) {
    safeEnd -= 1;
  }
  if (safeEnd <= safeStart) return null;

  let startPos: { node: Text; offset: number } | null = null;
  let endPos: { node: Text; offset: number } | null = null;

  for (const seg of segments) {
    if (startPos === null && safeStart >= seg.start && safeStart < seg.end) {
      startPos = { node: seg.node, offset: safeStart - seg.start };
    }
    if (safeEnd > seg.start && safeEnd <= seg.end) {
      endPos = { node: seg.node, offset: safeEnd - seg.start };
      break;
    }
  }

  if (!startPos || !endPos) return null;
  const range = document.createRange();
  range.setStart(startPos.node, startPos.offset);
  range.setEnd(endPos.node, endPos.offset);
  return range;
}

/**
 * Find sentence boundaries containing `cursorIdx`, preferring `Intl.Segmenter`
 * with a punctuation regex fallback.
 */
export function findSentenceBounds(
  fullText: string,
  cursorIdx: number
): { start: number; end: number } | null {
  if (!fullText.trim()) return null;

  const nonEmpty: Array<{ start: number; end: number }> = [];
  const intlObj = typeof Intl !== "undefined" ? (Intl as IntlWithSegmenter) : null;

  if (intlObj?.Segmenter) {
    try {
      const segmenter = new intlObj.Segmenter(undefined, { granularity: "sentence" });
      for (const part of segmenter.segment(fullText)) {
        const s = part.index;
        const e = s + part.segment.length;
        if (part.segment.trim().length > 0) {
          nonEmpty.push({ start: s, end: e });
        }
      }
    } catch {
      // Fall through to regex fallback.
    }
  }

  if (nonEmpty.length === 0) {
    FALLBACK_SENTENCE_RE.lastIndex = 0;
    let match = FALLBACK_SENTENCE_RE.exec(fullText);
    while (match) {
      const s = match.index;
      const e = s + match[0].length;
      if (match[0].trim().length > 0) {
        nonEmpty.push({ start: s, end: e });
      }
      match = FALLBACK_SENTENCE_RE.exec(fullText);
    }
  }

  if (nonEmpty.length === 0) {
    return null;
  }

  const safeCursor = Math.max(0, Math.min(fullText.length, cursorIdx));

  for (const span of nonEmpty) {
    if (safeCursor >= span.start && safeCursor < span.end) {
      return span;
    }
  }

  // Cursor is before the first non-empty sentence.
  if (safeCursor <= nonEmpty[0].start) {
    return nonEmpty[0];
  }

  // Snap trailing whitespace right after a sentence back to the preceding sentence.
  let best = nonEmpty[nonEmpty.length - 1];
  for (const span of nonEmpty) {
    if (span.end <= safeCursor) {
      best = span;
    } else {
      break;
    }
  }
  return best;
}

function getVisibleRectInSpread(
  rect: DOMRect,
  colRect: DOMRect,
  translateX: number,
  viewportW: number,
  viewportH: number
): boolean {
  if (rect.width < 0.5 && rect.height < 0.5) return false;
  const left = rect.left - colRect.left + translateX;
  const right = rect.right - colRect.left + translateX;
  const top = rect.top - colRect.top;
  const bottom = rect.bottom - colRect.top;
  return (
    left >= -2 &&
    right <= viewportW + 2 &&
    bottom > 0 &&
    top < viewportH
  );
}

/**
 * Clamp `range` to characters visibly rendered on the current open spread so
 * clicking a paragraph that wraps across a page break bookmarks only the visible
 * portion on the open page(s).
 */
export function clampRangeToVisibleSpread(
  columnsEl: HTMLElement,
  range: Range,
  spreadIndex: number,
  metrics: SpreadMetrics
): Range | null {
  if (metrics.effectiveLayout === "scroll") {
    return range;
  }

  const colRect = columnsEl.getBoundingClientRect();
  const translateX = calculateSpreadTranslateX(spreadIndex, metrics);
  const vpW = metrics.viewportWidthPx;
  const vpH = metrics.viewportHeightPx;

  // Fast path: range already lies entirely within the visible spread.
  const wholeRects = range.getClientRects();
  let allVisible = wholeRects.length > 0;
  let anyVisible = false;
  for (let i = 0; i < wholeRects.length; i += 1) {
    const r = wholeRects[i];
    if (r.width < 0.5 && r.height < 0.5) continue;
    if (getVisibleRectInSpread(r, colRect, translateX, vpW, vpH)) {
      anyVisible = true;
    } else {
      allVisible = false;
    }
  }
  if (allVisible && anyVisible) {
    return range;
  }

  // Walk intersecting text nodes and narrow to first/last visible non-whitespace char.
  const walker = document.createTreeWalker(columnsEl, NodeFilter.SHOW_TEXT);
  const probe = document.createRange();
  let startPos: { node: Text; offset: number } | null = null;
  let endPos: { node: Text; offset: number } | null = null;

  const isCharVisible = (node: Text, idx: number): boolean => {
    probe.setStart(node, idx);
    probe.setEnd(node, idx + 1);
    const rects = probe.getClientRects();
    for (let i = 0; i < rects.length; i += 1) {
      if (getVisibleRectInSpread(rects[i], colRect, translateX, vpW, vpH)) {
        return true;
      }
    }
    return false;
  };

  let current = walker.nextNode() as Text | null;
  while (current) {
    const raw = current.textContent ?? "";
    const span = getIntersectingTextSpan(range, current);
    if (span !== null) {
      const localStart = span.start;
      const localEnd = span.end;

      probe.setStart(current, localStart);
      probe.setEnd(current, localEnd);
      const nodeRects = probe.getClientRects();
      let nodeAllVisible = nodeRects.length > 0;
      let nodeAnyVisible = false;
      for (let i = 0; i < nodeRects.length; i += 1) {
        const r = nodeRects[i];
        if (r.width < 0.5 && r.height < 0.5) continue;
        if (getVisibleRectInSpread(r, colRect, translateX, vpW, vpH)) {
          nodeAnyVisible = true;
        } else {
          nodeAllVisible = false;
        }
      }

      if (nodeAnyVisible && nodeAllVisible) {
        // Fast path for fully visible text nodes inside the range.
        let firstNonWs = -1;
        let lastNonWs = -1;
        for (let i = localStart; i < localEnd; i += 1) {
          if (!/\s/.test(raw[i])) {
            if (firstNonWs === -1) firstNonWs = i;
            lastNonWs = i;
          }
        }
        if (firstNonWs !== -1) {
          if (startPos === null) {
            startPos = { node: current, offset: firstNonWs };
          }
          endPos = { node: current, offset: lastNonWs + 1 };
        }
      } else if (nodeAnyVisible || !nodeAllVisible) {
        // Scan edge text node precisely.
        for (let i = localStart; i < localEnd; i += 1) {
          if (/\s/.test(raw[i])) continue;
          if (isCharVisible(current, i)) {
            if (startPos === null) {
              startPos = { node: current, offset: i };
            }
            endPos = { node: current, offset: i + 1 };
          }
        }
      }
    }
    current = walker.nextNode() as Text | null;
  }

  if (!startPos || !endPos) {
    return null;
  }

  const clamped = document.createRange();
  clamped.setStart(startPos.node, startPos.offset);
  clamped.setEnd(endPos.node, endPos.offset);
  return clamped;
}

function mapCaretToBlockCursor(
  caretNode: Node,
  caretOffset: number,
  segments: ReadonlyArray<TextSegmentEntry>,
  blockEl: HTMLElement
): number {
  if (caretNode.nodeType === Node.TEXT_NODE) {
    for (const seg of segments) {
      if (seg.node === caretNode) {
        return seg.start + Math.max(0, Math.min(seg.end - seg.start, caretOffset));
      }
    }
  }

  // Element container caret: snap to the nearest segment around child offset.
  if (caretNode instanceof Element) {
    const child = caretNode.childNodes[Math.min(caretOffset, Math.max(0, caretNode.childNodes.length - 1))];
    if (child) {
      for (const seg of segments) {
        if (child === seg.node || child.contains(seg.node)) {
          return seg.start;
        }
      }
    }
    if (caretNode === blockEl && caretOffset >= caretNode.childNodes.length && segments.length > 0) {
      return segments[segments.length - 1].end;
    }
  }

  return 0;
}

/**
 * Resolve the paragraph or sentence `Range` under `(clientX, clientY)`, clamped
 * to the currently visible spread with a proximity guard so hovering blank
 * margins never falsely targets distant text.
 */
export function resolveTextRangeAtPoint(
  columnsEl: HTMLElement,
  clientX: number,
  clientY: number,
  unit: BookmarkPickUnit,
  spreadIndex: number,
  metrics: SpreadMetrics
): Range | null {
  const caret = resolveCaretAtPoint(clientX, clientY);
  if (!caret || !columnsEl.contains(caret.node)) {
    return null;
  }

  const blockEl = findReadableBlockElement(caret.node, columnsEl);
  if (!blockEl) {
    return null;
  }

  const { fullText, segments } = collectBlockTextSegments(blockEl);
  if (!fullText.trim() || segments.length === 0) {
    return null;
  }

  let rawRange: Range | null = null;
  if (unit === "paragraph") {
    rawRange = buildRangeFromBlockSpan(segments, 0, fullText.length, fullText);
  } else {
    const cursorIdx = mapCaretToBlockCursor(caret.node, caret.offset, segments, blockEl);
    const bounds = findSentenceBounds(fullText, cursorIdx);
    if (!bounds) return null;
    rawRange = buildRangeFromBlockSpan(segments, bounds.start, bounds.end, fullText);
  }

  if (!rawRange) return null;

  const clamped = clampRangeToVisibleSpread(columnsEl, rawRange, spreadIndex, metrics);
  if (!clamped) return null;

  // Proximity check against the final clamped rects.
  const rects = clamped.getClientRects();
  let nearPointer = false;
  for (let i = 0; i < rects.length; i += 1) {
    const r = rects[i];
    if (r.width < 0.5 && r.height < 0.5) continue;
    if (
      clientX >= r.left - 28 &&
      clientX <= r.right + 28 &&
      clientY >= r.top - 14 &&
      clientY <= r.bottom + 14
    ) {
      nearPointer = true;
      break;
    }
  }

  return nearPointer ? clamped : null;
}

/**
 * Project a DOM `Range` into viewport/content-relative overlay rectangles that
 * match the exact resting position of `spreadIndex` without reflowing prose or
 * drifting during CSS `translateX` transitions.
 */
export function extractRangeOverlayRects(
  columnsEl: HTMLElement,
  range: Range,
  metrics: SpreadMetrics,
  spreadIndex: number
): OverlayRect[] {
  const colRect = columnsEl.getBoundingClientRect();
  const isScroll = metrics.effectiveLayout === "scroll";
  const translateX = isScroll ? 0 : calculateSpreadTranslateX(spreadIndex, metrics);
  const vpW = metrics.viewportWidthPx;
  const vpH = metrics.viewportHeightPx;

  const rawRects: OverlayRect[] = [];
  const clientRects = range.getClientRects();

  for (let i = 0; i < clientRects.length; i += 1) {
    const r = clientRects[i];
    if (r.width < 1 || r.height < 1) continue;

    let left = r.left - colRect.left + translateX;
    let right = left + r.width;
    let top = r.top - colRect.top;
    let bottom = top + r.height;

    if (!isScroll) {
      if (right <= 0 || left >= vpW || bottom <= 0 || top >= vpH) {
        continue;
      }
      left = Math.max(0, left);
      right = Math.min(vpW, right);
      top = Math.max(0, top);
      bottom = Math.min(vpH, bottom);
    }

    const width = right - left;
    const height = bottom - top;
    if (width < 1 || height < 1) continue;

    rawRects.push({ left, top, width, height });
  }

  if (rawRects.length <= 1) {
    return rawRects;
  }

  // Merge same-line overlapping/adjacent fragments caused by inline <em>/<strong> tags.
  rawRects.sort((a, b) => {
    if (Math.abs(a.top - b.top) > 3) return a.top - b.top;
    return a.left - b.left;
  });

  const merged: OverlayRect[] = [rawRects[0]];
  for (let i = 1; i < rawRects.length; i += 1) {
    const cur = rawRects[i];
    const prev = merged[merged.length - 1];
    const sameLine = Math.abs(cur.top - prev.top) <= 3;
    const overlapsOrTouches = cur.left <= prev.left + prev.width + 2;
    if (sameLine && overlapsOrTouches) {
      const right = Math.max(prev.left + prev.width, cur.left + cur.width);
      const bottom = Math.max(prev.top + prev.height, cur.top + cur.height);
      prev.left = Math.min(prev.left, cur.left);
      prev.top = Math.min(prev.top, cur.top);
      prev.width = right - prev.left;
      prev.height = bottom - prev.top;
    } else {
      merged.push(cur);
    }
  }

  return merged;
}

/**
 * Normalize and truncate picked passage text into a clean bookmark excerpt.
 */
export function formatBookmarkExcerpt(
  text: string,
  maxLen = 220
): string | null {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  if (collapsed.length <= maxLen) {
    return collapsed;
  }
  const limit = Math.max(1, maxLen - 3);
  let slice = collapsed.slice(0, limit);
  const lastSpace = slice.lastIndexOf(" ");
  if (lastSpace > limit - 30 && lastSpace > 0) {
    slice = slice.slice(0, lastSpace);
  }
  return `${slice.trimEnd()}...`;
}
