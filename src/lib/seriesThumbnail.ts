import type { SeriesSummary } from "../types/olive";

const STORAGE_KEY = "olivereader-series-cover-last";

let memoryMap: Record<string, number> | null = null;

function readLastShownMap(): Record<string, number> {
  if (memoryMap !== null) return memoryMap;
  const loaded: Record<string, number> = {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "number" && Number.isFinite(v)) {
            loaded[k] = v;
          }
        }
      }
    }
  } catch {
    // Ignore storage unavailability.
  }
  memoryMap = loaded;
  return loaded;
}

function writeLastShownMap(map: Record<string, number>) {
  memoryMap = map;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage unavailability.
  }
}

/**
 * Pick which book cover to display for a series on load.
 * When multiple chapters/volumes are selected, guarantees a different cover
 * than the previously shown one (alternating cleanly for 2, never repeating
 * back-to-back for 3+).
 */
export function pickSeriesThumbnailForLoad(
  series: Pick<SeriesSummary, "id" | "coverBookId" | "customCoverBookIds">
): number | null {
  const candidates = (series.customCoverBookIds ?? []).filter((id) =>
    Number.isFinite(id)
  );
  if (candidates.length === 0) {
    return series.coverBookId ?? null;
  }
  if (candidates.length === 1) {
    return candidates[0];
  }

  const map = readLastShownMap();
  const key = String(series.id);
  const lastShown = map[key];
  const pool =
    lastShown !== undefined
      ? candidates.filter((id) => id !== lastShown)
      : candidates;
  const effectivePool = pool.length > 0 ? pool : candidates;
  const picked =
    effectivePool[Math.floor(Math.random() * effectivePool.length)];
  map[key] = picked;
  writeLastShownMap(map);
  return picked;
}
