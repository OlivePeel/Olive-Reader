import { invoke } from "@tauri-apps/api/core";
import {
  DEFAULT_SETTINGS,
  type AppSettings,
  type BatchCopyResult,
  type BatchLinkResult,
  type BatchReadingProgressEntry,
  type BookListItem,
  type BookListQuery,
  type BookmarkDto,
  type CategorySummary,
  type CopyLibraryItemInput,
  type DeleteCategoryResult,
  type ExportAnnotationsResult,
  type LibrarySourceDto,
  type LibrarySourceMode,
  type LinkLibraryItemInput,
  type PortableFolderTarget,
  type PortablePathsDto,
  type ReadingProgressDto,
  type ReadingSessionDto,
  type ReadingStatsDto,
  type ScanSummary,
  type SelectionInspectionResult,
  type SeriesSummary,
  type ShelfSummary,
} from "../types/olive";

export function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in window
  );
}

const PREVIEW_CATEGORIES: CategorySummary[] = [
  { id: 1, name: "Books", slug: "books", folderName: "Books", kind: "book", sortOrder: 10, isDefault: true, bookCount: 0 },
  { id: 2, name: "Light Novels", slug: "light-novels", folderName: "Light Novels", kind: "book", sortOrder: 20, isDefault: true, bookCount: 0 },
  { id: 3, name: "Manga", slug: "manga", folderName: "Manga", kind: "manga", sortOrder: 30, isDefault: true, bookCount: 0 },
  { id: 4, name: "Comics", slug: "comics", folderName: "Comics", kind: "comic", sortOrder: 40, isDefault: true, bookCount: 0 },
  { id: 5, name: "Documents", slug: "documents", folderName: "Documents", kind: "document", sortOrder: 50, isDefault: true, bookCount: 0 },
];

const PREVIEW_PATHS: PortablePathsDto = {
  root: "./OliveReader",
  libraryDir: "./OliveReader/library",
  dataDir: "./OliveReader/data",
  dbPath: "./OliveReader/data/library.db",
  settingsPath: "./OliveReader/data/settings.json",
  coversDir: "./OliveReader/data/cache/covers",
  fontsDir: "./OliveReader/data/fonts",
  logsDir: "./OliveReader/data/logs",
  webviewDir: "./OliveReader/data/webview",
  isDevMode: true,
};

export async function getPortablePaths(): Promise<PortablePathsDto> {
  if (!isTauriRuntime()) {
    return PREVIEW_PATHS;
  }
  return invoke<PortablePathsDto>("get_portable_paths");
}

export async function getSettings(): Promise<AppSettings> {
  if (!isTauriRuntime()) {
    return DEFAULT_SETTINGS;
  }
  return invoke<AppSettings>("get_settings");
}

export async function saveSettings(settings: AppSettings): Promise<AppSettings> {
  if (!isTauriRuntime()) {
    return settings;
  }
  return invoke<AppSettings>("save_settings", { settings });
}

export async function listCategories(): Promise<CategorySummary[]> {
  if (!isTauriRuntime()) {
    return PREVIEW_CATEGORIES;
  }
  return invoke<CategorySummary[]>("list_categories");
}

export async function scanLibrary(): Promise<ScanSummary> {
  if (!isTauriRuntime()) {
    return { added: 0, updated: 0, unchanged: 0, missing: 0, total: 0, categoriesFound: PREVIEW_CATEGORIES.length, addedBookIds: [] };
  }
  return invoke<ScanSummary>("scan_library");
}

export async function pickFolderDialog(): Promise<string | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  return invoke<string | null>("pick_folder_dialog");
}

export async function pickBookFilesDialog(): Promise<string[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<string[]>("pick_book_files_dialog");
}

export async function inspectImportSelection(
  paths: string[]
): Promise<SelectionInspectionResult> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("This action requires the Olive Reader desktop app.")
    );
  }
  return invoke<SelectionInspectionResult>("inspect_import_selection", {
    paths,
  });
}

export async function linkLibraryItemsBatch(
  items: LinkLibraryItemInput[]
): Promise<BatchLinkResult> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("This action requires the Olive Reader desktop app.")
    );
  }
  return invoke<BatchLinkResult>("link_library_items_batch", { items });
}

export async function copyLibraryItemsBatch(
  items: CopyLibraryItemInput[]
): Promise<BatchCopyResult> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("This action requires the Olive Reader desktop app.")
    );
  }
  return invoke<BatchCopyResult>("copy_library_items_batch", { items });
}

export async function listLibrarySources(): Promise<LibrarySourceDto[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<LibrarySourceDto[]>("list_library_sources");
}

export async function addLibrarySource(params: {
  path: string;
  mode: LibrarySourceMode;
  categorySlug?: string | null;
  label?: string | null;
}): Promise<LibrarySourceDto> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("This action requires the Olive Reader desktop app.")
    );
  }
  return invoke<LibrarySourceDto>("add_library_source", {
    path: params.path,
    mode: params.mode,
    categorySlug: params.categorySlug ?? null,
    label: params.label ?? null,
  });
}

export async function removeLibrarySource(sourceId: number): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke("remove_library_source", { sourceId });
}

export async function toggleLibrarySource(
  sourceId: number,
  enabled: boolean
): Promise<LibrarySourceDto> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("This action requires the Olive Reader desktop app.")
    );
  }
  return invoke<LibrarySourceDto>("toggle_library_source", {
    sourceId,
    enabled,
  });
}

export async function listBooks(query: BookListQuery = {}): Promise<BookListItem[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<BookListItem[]>("list_books", { query });
}

export async function listBooksByIds(bookIds: number[]): Promise<BookListItem[]> {
  if (!isTauriRuntime() || bookIds.length === 0) {
    return [];
  }
  return invoke<BookListItem[]>("list_books_by_ids", { bookIds });
}

export async function batchUpdateReadingProgress(
  entries: BatchReadingProgressEntry[]
): Promise<number> {
  if (!isTauriRuntime() || entries.length === 0) {
    return 0;
  }
  return invoke<number>("batch_update_reading_progress", { entries });
}

export async function openPortableFolder(target: PortableFolderTarget): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke("open_portable_folder", { target });
}

export async function listSeries(categorySlug?: string): Promise<SeriesSummary[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<SeriesSummary[]>("list_series", {
    categorySlug: categorySlug ?? null,
  });
}

export async function listSeriesBooks(seriesId: number): Promise<BookListItem[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<BookListItem[]>("list_series_books", { seriesId });
}

export async function getNextInSeries(bookId: number): Promise<BookListItem | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  return invoke<BookListItem | null>("get_next_in_series", { bookId });
}

export async function listShelves(): Promise<ShelfSummary[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<ShelfSummary[]>("list_shelves");
}

export async function createShelf(
  name: string,
  description?: string | null
): Promise<ShelfSummary> {
  if (!isTauriRuntime()) {
    return {
      id: Date.now(),
      name,
      description: description ?? null,
      sortOrder: 100,
      bookCount: 0,
      bookIds: [],
    };
  }
  return invoke<ShelfSummary>("create_shelf", {
    name,
    description: description ?? null,
  });
}

export async function deleteShelf(shelfId: number): Promise<boolean> {
  if (!isTauriRuntime()) {
    return true;
  }
  return invoke<boolean>("delete_shelf", { shelfId });
}

export async function setShelfBooks(
  shelfId: number,
  bookIds: number[]
): Promise<number> {
  if (!isTauriRuntime()) {
    return bookIds.length;
  }
  return invoke<number>("set_shelf_books", { shelfId, bookIds });
}

export async function addSeriesToShelf(
  shelfId: number,
  seriesId: number
): Promise<number> {
  if (!isTauriRuntime()) {
    return 0;
  }
  return invoke<number>("add_series_to_shelf", { shelfId, seriesId });
}

export async function addBooksToShelf(
  shelfId: number,
  bookIds: number[]
): Promise<number> {
  if (!isTauriRuntime() || bookIds.length === 0) {
    return 0;
  }
  return invoke<number>("add_books_to_shelf", { shelfId, bookIds });
}

export async function toggleBookShelf(
  shelfId: number,
  bookId: number
): Promise<boolean> {
  if (!isTauriRuntime()) {
    return true;
  }
  return invoke<boolean>("toggle_book_shelf", { shelfId, bookId });
}

export async function listShelfBooks(shelfId: number): Promise<BookListItem[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<BookListItem[]>("list_shelf_books", { shelfId });
}

export async function createCustomCategory(
  name: string,
  icon?: string | null
): Promise<CategorySummary> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("This action requires the Olive Reader desktop app.")
    );
  }
  return invoke<CategorySummary>("create_custom_category", {
    name,
    icon: icon ?? null,
  });
}

export async function updateCategory(
  categoryId: number,
  name: string,
  icon?: string | null
): Promise<CategorySummary> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("This action requires the Olive Reader desktop app.")
    );
  }
  return invoke<CategorySummary>("update_category", {
    categoryId,
    name,
    icon: icon ?? null,
  });
}

export async function deleteCustomCategory(
  categoryId: number
): Promise<DeleteCategoryResult> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("This action requires the Olive Reader desktop app.")
    );
  }
  return invoke<DeleteCategoryResult>("delete_custom_category", {
    categoryId,
  });
}

export async function saveReadingProgress(
  bookId: number,
  readingStatus: string,
  progressPercent: number,
  progressAnchor?: string | null
): Promise<ReadingProgressDto | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  return invoke<ReadingProgressDto>("save_reading_progress", {
    bookId,
    readingStatus,
    progressPercent,
    progressAnchor: progressAnchor ?? null,
  });
}

export async function listBookmarks(bookId: number): Promise<BookmarkDto[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<BookmarkDto[]>("list_bookmarks", { bookId });
}

export async function createBookmark(
  bookId: number,
  label: string,
  anchor: string,
  excerpt?: string | null
): Promise<BookmarkDto> {
  if (!isTauriRuntime()) {
    return {
      id: Date.now(),
      bookId,
      label,
      anchor,
      excerpt: excerpt ?? null,
      createdAt: new Date().toISOString(),
    };
  }
  return invoke<BookmarkDto>("create_bookmark", {
    bookId,
    label,
    anchor,
    excerpt: excerpt ?? null,
  });
}

export async function deleteBookmark(bookmarkId: number): Promise<boolean> {
  if (!isTauriRuntime()) {
    return true;
  }
  return invoke<boolean>("delete_bookmark", { bookmarkId });
}

export async function recordReadingSession(
  bookId: number,
  startedAt: string,
  endedAt: string,
  durationSeconds: number,
  pagesRead: number
): Promise<ReadingSessionDto | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  return invoke<ReadingSessionDto>("record_reading_session", {
    bookId,
    startedAt,
    endedAt,
    durationSeconds,
    pagesRead,
  });
}

export async function getReadingStats(): Promise<ReadingStatsDto> {
  if (!isTauriRuntime()) {
    return {
      totalBooks: 0,
      totalPages: 0,
      booksCompleted: 0,
      booksInProgress: 0,
      booksUnread: 0,
      completionRate: 0,
      totalLibrarySizeBytes: 0,
      categories: [],
      series: [],
      formats: [],
      perBook: [],
    };
  }
  return invoke<ReadingStatsDto>("get_reading_stats");
}

export async function exportAnnotations(
  bookId: number,
  format: "markdown" | "json"
): Promise<ExportAnnotationsResult> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("This action requires the Olive Reader desktop app.")
    );
  }
  return invoke<ExportAnnotationsResult>("export_annotations", {
    bookId,
    format,
  });
}

export function buildOliveUrl(route: string): string {
  const cleanRoute = route.replace(/^\/+/, "");
  const isWindows =
    typeof navigator !== "undefined" && /windows/i.test(navigator.userAgent);
  return isWindows
    ? `http://olive.localhost/${cleanRoute}`
    : `olive://localhost/${cleanRoute}`;
}

export function getBookCoverUrl(bookId: number, coverVersion?: number): string {
  const suffix = coverVersion ? `?v=${coverVersion}` : "";
  return buildOliveUrl(`cover/${bookId}${suffix}`);
}

export function formatFileSize(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  return unitIdx === 0 ? `${Math.round(value)} ${units[unitIdx]}` : `${value.toFixed(1)} ${units[unitIdx]}`;
}

export const MOUSE_BACK_BUTTON = 3;
export const MOUSE_FORWARD_BUTTON = 4;

const MODIFIER_ONLY_KEYS = new Set([
  "Control",
  "Shift",
  "Alt",
  "Meta",
  "AltGraph",
  "Dead",
  "Process",
  "Unidentified",
]);

export function formatShortcutEvent(event: KeyboardEvent): string | null {
  if (MODIFIER_ONLY_KEYS.has(event.key)) {
    return null;
  }
  const parts: string[] = [];
  if (event.ctrlKey || event.metaKey) parts.push("Ctrl");
  if (event.altKey) parts.push("Alt");
  if (
    event.shiftKey &&
    (event.key.length > 1 || event.key === " " || /^[a-zA-Z]$/.test(event.key))
  ) {
    parts.push("Shift");
  }

  let keyName = event.key;
  if (keyName === " ") {
    keyName = "Space";
  } else if (keyName.length === 1) {
    keyName = keyName.toUpperCase();
  }
  parts.push(keyName);
  return parts.join("+");
}

export function formatMouseShortcutEvent(event: MouseEvent): string | null {
  let buttonName: string | null = null;
  if (event.button === MOUSE_BACK_BUTTON) {
    buttonName = "MouseBack";
  } else if (event.button === MOUSE_FORWARD_BUTTON) {
    buttonName = "MouseForward";
  }
  if (!buttonName) {
    return null;
  }
  const parts: string[] = [];
  if (event.ctrlKey || event.metaKey) parts.push("Ctrl");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  parts.push(buttonName);
  return parts.join("+");
}

export function formatShortcutLabel(combo: string): string {
  return combo
    .replace(/\bMouseBack\b/gi, "Mouse Back")
    .replace(/\bMouseForward\b/gi, "Mouse Forward");
}

export function getShortcutBinding(
  shortcuts: Record<string, string>,
  action: string,
  defaultCombo: string
): string {
  return Object.prototype.hasOwnProperty.call(shortcuts, action)
    ? shortcuts[action]
    : defaultCombo;
}

export function matchesShortcut(
  event: KeyboardEvent,
  combo: string | undefined
): boolean {
  if (!combo || !combo.trim()) return false;
  const formatted = formatShortcutEvent(event);
  if (!formatted) return false;
  return formatted.toLowerCase() === combo.trim().toLowerCase();
}

export function matchesMouseShortcut(
  event: MouseEvent,
  combo: string | undefined
): boolean {
  if (!combo || !combo.trim()) return false;
  const formatted = formatMouseShortcutEvent(event);
  if (!formatted) return false;
  return formatted.toLowerCase() === combo.trim().toLowerCase();
}

export function matchesAnyShortcut(
  event: KeyboardEvent,
  combos: Array<string | undefined>
): boolean {
  return combos.some((combo) => matchesShortcut(event, combo));
}

export function matchesAnyMouseShortcut(
  event: MouseEvent,
  combos: Array<string | undefined>
): boolean {
  return combos.some((combo) => matchesMouseShortcut(event, combo));
}

export function isModalOverlayOpen(options?: {
  includeReaderDrawer?: boolean;
}): boolean {
  if (typeof document === "undefined") return false;
  const selectors = [
    ".settings-drawer",
    "dialog[open]",
    "[role='dialog'][aria-modal='true']:not(.reader-drawer)",
    ".app-context-menu.is-open",
    ".app-context-menu:popover-open",
  ];
  if (options?.includeReaderDrawer) {
    selectors.push(".reader-drawer");
  }
  return Boolean(document.querySelector(selectors.join(", ")));
}
