import type {
  AppSettings,
  MangaDirection,
  MangaLayoutMode,
} from "../../types/olive";

export type MangaFitMode = "fit-height" | "fit-width" | "fit-screen" | "custom";

export interface MangaPageItem {
  index: number;
  resourcePath: string;
  url: string;
  width: number | null;
  height: number | null;
  isSpread: boolean;
  isCover: boolean;
}

export interface MangaTocEntry {
  id: string;
  label: string;
  href: string;
  depth: number;
}

export interface MangaManifest {
  bookId: number;
  title: string;
  series: string | null;
  volumeNumber: number | null;
  author: string | null;
  description: string | null;
  format: string;
  categoryKind: string;
  defaultDirection: MangaDirection | string;
  directionFromMetadata: MangaDirection | string | null;
  pageCount: number;
  pages: MangaPageItem[];
  toc: MangaTocEntry[];
  initialPageIndex: number;
  progressAnchor: string | null;
  nextVolumeBookId: number | null;
  nextVolumeTitle: string | null;
}

export interface MangaPagePayloadDto {
  bookId: number;
  entryPath: string;
  mimeType: string;
  byteLength: number;
  dataBase64: string;
  dataUrl: string;
}

export type SpreadReason =
  | "pair"
  | "cover"
  | "before-cover"
  | "wide"
  | "before-wide"
  | "trailing"
  | "single"
  | "webtoon";

export interface SpreadSlot {
  slotIndex: number;
  /** Pages in logical reading order (1 item if solo, 2 items if paired). */
  readingPages: MangaPageItem[];
  /** Pages in left-to-right visual display order (swapped for RTL pairs). */
  visualPages: MangaPageItem[];
  /** True when only one page renders in this slot. */
  isSolo: boolean;
  /** True when this slot renders a wide landscape splash page. */
  isWideSplash: boolean;
  /** Layout reason explaining why the slot is paired or solo. */
  reason: SpreadReason;
  /** First (lowest) page index represented by this slot. */
  startPageIndex: number;
  /** Last (highest) page index represented by this slot. */
  endPageIndex: number;
}

export interface SpreadPlanOptions {
  layout: MangaLayoutMode;
  direction: MangaDirection;
  coverOffset: boolean;
}

export interface ResolvedMangaDefaults {
  direction: MangaDirection;
  layout: MangaLayoutMode;
  coverOffset: boolean;
}

/** Aspect-ratio threshold above which a page is treated as a wide double-page splash. */
export const WIDE_SPREAD_RATIO = 1.15;

/**
 * Determine whether a page should be rendered solo as a wide landscape splash.
 */
export function isWideLandscapePage(
  page: Pick<MangaPageItem, "width" | "height" | "isSpread">
): boolean {
  if (page.isSpread) {
    return true;
  }
  if (
    page.width != null &&
    page.height != null &&
    page.height > 0 &&
    page.width > page.height * WIDE_SPREAD_RATIO
  ) {
    return true;
  }
  return false;
}

/**
 * Resolve smart initial Manga/Comic defaults:
 * - Explicit ComicInfo.xml reading direction takes top priority.
 * - Comics category defaults to LTR.
 * - Manga category defaults to RTL double-page spread with cover offset enabled.
 */
export function resolveMangaDefaults(
  categoryKind: string,
  directionFromMetadata: string | null | undefined,
  settings: Pick<AppSettings, "mangaDirection" | "mangaLayout">
): ResolvedMangaDefaults {
  const normalizedMeta = directionFromMetadata?.trim().toLowerCase();
  const normalizedKind = categoryKind.trim().toLowerCase();

  let direction: MangaDirection;
  if (normalizedMeta === "rtl" || normalizedMeta === "ltr") {
    direction = normalizedMeta;
  } else if (normalizedKind === "comic") {
    direction = "ltr";
  } else if (normalizedKind === "manga") {
    direction = "rtl";
  } else {
    direction = settings.mangaDirection === "ltr" ? "ltr" : "rtl";
  }

  const layout: MangaLayoutMode =
    settings.mangaLayout === "single" ||
    settings.mangaLayout === "webtoon" ||
    settings.mangaLayout === "spread"
      ? settings.mangaLayout
      : "spread";

  return {
    direction,
    layout,
    coverOffset: true,
  };
}

/**
 * Plan ordered viewport slots for Single, Double-Page Spread (RTL or LTR),
 * or Webtoon/Long-Strip layouts.
 *
 * Spread rules:
 * - Wide landscape splash pages always render solo.
 * - When `coverOffset` is true, page 0 (or pages explicitly flagged `isCover`) renders solo
 *   so interior spreads pair cleanly as printed.
 * - A normal page immediately preceding a wide splash renders solo so it never pairs
 *   awkwardly beside a double-page spread.
 * - In RTL spreads, `[first, second]` in reading order displays visually left-to-right as `[second, first]`.
 */
export function planMangaSpreads(
  pages: readonly MangaPageItem[],
  options: SpreadPlanOptions
): SpreadSlot[] {
  if (pages.length === 0) {
    return [];
  }

  const { layout, direction, coverOffset } = options;

  if (layout === "single" || layout === "webtoon") {
    const reason: SpreadReason = layout === "webtoon" ? "webtoon" : "single";
    return pages.map((page, idx) => ({
      slotIndex: idx,
      readingPages: [page],
      visualPages: [page],
      isSolo: true,
      isWideSplash: isWideLandscapePage(page),
      reason,
      startPageIndex: page.index,
      endPageIndex: page.index,
    }));
  }

  const slots: SpreadSlot[] = [];
  let i = 0;

  while (i < pages.length) {
    const current = pages[i];
    const currentWide = isWideLandscapePage(current);

    if (currentWide) {
      slots.push({
        slotIndex: slots.length,
        readingPages: [current],
        visualPages: [current],
        isSolo: true,
        isWideSplash: true,
        reason: "wide",
        startPageIndex: current.index,
        endPageIndex: current.index,
      });
      i += 1;
      continue;
    }

    if (coverOffset && (i === 0 || current.isCover)) {
      slots.push({
        slotIndex: slots.length,
        readingPages: [current],
        visualPages: [current],
        isSolo: true,
        isWideSplash: false,
        reason: "cover",
        startPageIndex: current.index,
        endPageIndex: current.index,
      });
      i += 1;
      continue;
    }

    const next = pages[i + 1];
    if (!next) {
      slots.push({
        slotIndex: slots.length,
        readingPages: [current],
        visualPages: [current],
        isSolo: true,
        isWideSplash: false,
        reason: "trailing",
        startPageIndex: current.index,
        endPageIndex: current.index,
      });
      i += 1;
      continue;
    }

    if (isWideLandscapePage(next)) {
      slots.push({
        slotIndex: slots.length,
        readingPages: [current],
        visualPages: [current],
        isSolo: true,
        isWideSplash: false,
        reason: "before-wide",
        startPageIndex: current.index,
        endPageIndex: current.index,
      });
      i += 1;
      continue;
    }

    if (coverOffset && next.isCover) {
      slots.push({
        slotIndex: slots.length,
        readingPages: [current],
        visualPages: [current],
        isSolo: true,
        isWideSplash: false,
        reason: "before-cover",
        startPageIndex: current.index,
        endPageIndex: current.index,
      });
      i += 1;
      continue;
    }

    const readingPages = [current, next];
    const visualPages = direction === "rtl" ? [next, current] : [current, next];
    slots.push({
      slotIndex: slots.length,
      readingPages,
      visualPages,
      isSolo: false,
      isWideSplash: false,
      reason: "pair",
      startPageIndex: current.index,
      endPageIndex: next.index,
    });
    i += 2;
  }

  return slots;
}

/**
 * Find the slot index containing a target 0-based page index.
 */
export function findSlotIndexForPage(
  slots: readonly SpreadSlot[],
  pageIndex: number
): number {
  if (slots.length === 0) {
    return 0;
  }
  const clamped = Math.max(0, pageIndex);
  const exact = slots.findIndex(
    (slot) => clamped >= slot.startPageIndex && clamped <= slot.endPageIndex
  );
  if (exact >= 0) {
    return exact;
  }
  return Math.min(slots.length - 1, clamped);
}

/**
 * Compute background prefetch page indices covering `N-1`, `N+1`, and `N+2`
 * relative to the active spread or page, excluding currently visible pages.
 */
export function getPrefetchPageIndices(
  totalPages: number,
  slots: readonly SpreadSlot[],
  currentSlotIndex: number,
  layout: MangaLayoutMode,
  currentPageIndex: number
): number[] {
  if (totalPages <= 1) {
    return [];
  }

  const visible = new Set<number>();
  const targets: number[] = [];

  if (layout === "spread" && slots.length > 0) {
    const active = slots[Math.max(0, Math.min(slots.length - 1, currentSlotIndex))];
    if (active) {
      for (const p of active.readingPages) {
        visible.add(p.index);
      }

      // Include previous slot (N-1) and next two slots (N+1, N+2)
      // as well as direct adjacent page indices.
      for (const offset of [1, 2, -1]) {
        const neighbor = slots[currentSlotIndex + offset];
        if (neighbor) {
          for (const p of neighbor.readingPages) {
            targets.push(p.index);
          }
        }
      }
      targets.push(
        active.endPageIndex + 1,
        active.endPageIndex + 2,
        active.startPageIndex - 1
      );
    }
  } else {
    visible.add(currentPageIndex);
    targets.push(currentPageIndex + 1, currentPageIndex + 2, currentPageIndex - 1);
  }

  const seen = new Set<number>();
  const result: number[] = [];
  for (const idx of targets) {
    if (idx < 0 || idx >= totalPages || visible.has(idx) || seen.has(idx)) {
      continue;
    }
    seen.add(idx);
    result.push(idx);
  }

  return result;
}

/**
 * Format human-readable page/spread status label (1-based display).
 */
export function formatSpreadLabel(
  slot: SpreadSlot | undefined,
  totalPages: number
): string {
  if (!slot || totalPages <= 0) {
    return "0 / 0";
  }
  if (slot.isSolo || slot.startPageIndex === slot.endPageIndex) {
    return `Page ${slot.startPageIndex + 1} / ${totalPages}`;
  }
  return `Pages ${slot.startPageIndex + 1}-${slot.endPageIndex + 1} / ${totalPages}`;
}

/**
 * Compute reading progress percentage (0-100, rounded to 0.1%).
 */
export function computeProgressPercent(
  endPageIndex: number,
  totalPages: number
): number {
  if (totalPages <= 0) {
    return 0;
  }
  if (totalPages === 1) {
    return 100;
  }
  const ratio = Math.max(0, Math.min(1, (endPageIndex + 1) / totalPages));
  return Math.round(ratio * 1000) / 10;
}
