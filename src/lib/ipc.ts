import { invoke } from "@tauri-apps/api/core";
import {
  DEFAULT_SETTINGS,
  type AniListAccountStatusDto,
  type AniListMediaSearchItem,
  type AniListRemoteStatus,
  type AniListSeriesLinkDto,
  type AniListSyncResultDto,
  type AniListSyncUnit,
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
  type SuwayomiBatchDownloadResult,
  type SuwayomiDownloadChapterInput,
  type SuwayomiDownloadQueueSnapshot,
  type SuwayomiExtensionDto,
  type SuwayomiMangaDetails,
  type SuwayomiRuntimeStatus,
  type SuwayomiSearchResult,
  type SuwayomiSeriesLinkDto,
  type SuwayomiSeriesUpdateDto,
  type SuwayomiServerInfo,
  type SuwayomiSourceDto,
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

export async function suwayomiTestConnection(params?: {
  serverUrl?: string;
  username?: string;
  password?: string;
}): Promise<SuwayomiServerInfo> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Suwayomi integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<SuwayomiServerInfo>("suwayomi_test_connection", {
    serverUrl: params?.serverUrl ?? null,
    username: params?.username ?? null,
    password: params?.password ?? null,
  });
}

export async function suwayomiListSources(): Promise<SuwayomiSourceDto[]> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Suwayomi integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<SuwayomiSourceDto[]>("suwayomi_list_sources");
}

export async function suwayomiSearchManga(params: {
  sourceId: string;
  query: string;
  page?: number;
  mode?: "POPULAR" | "LATEST";
}): Promise<SuwayomiSearchResult> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Suwayomi integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<SuwayomiSearchResult>("suwayomi_search_manga", {
    sourceId: params.sourceId,
    query: params.query,
    page: params.page ?? 1,
    mode: params.mode ?? "POPULAR",
  });
}

export async function suwayomiGetMangaDetails(
  mangaId: number
): Promise<SuwayomiMangaDetails> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Suwayomi integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<SuwayomiMangaDetails>("suwayomi_get_manga_details", {
    mangaId,
  });
}

export async function suwayomiFetchThumbnail(url: string): Promise<string> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Suwayomi integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<string>("suwayomi_fetch_thumbnail", { url });
}

export async function suwayomiDownloadChapters(params: {
  seriesTitle: string;
  author?: string | null;
  description?: string | null;
  targetCategoryFolder?: string | null;
  chapters: SuwayomiDownloadChapterInput[];
}): Promise<SuwayomiBatchDownloadResult> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Suwayomi integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<SuwayomiBatchDownloadResult>("suwayomi_download_chapters", {
    seriesTitle: params.seriesTitle,
    author: params.author ?? null,
    description: params.description ?? null,
    targetCategoryFolder: params.targetCategoryFolder ?? null,
    chapters: params.chapters,
  });
}

export async function suwayomiEnqueueDownloads(params: {
  mangaId: number;
  sourceId?: string | null;
  seriesTitle: string;
  author?: string | null;
  description?: string | null;
  targetCategoryFolder?: string | null;
  chapters: SuwayomiDownloadChapterInput[];
}): Promise<SuwayomiDownloadQueueSnapshot> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Suwayomi integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<SuwayomiDownloadQueueSnapshot>("suwayomi_enqueue_downloads", {
    mangaId: params.mangaId,
    sourceId: params.sourceId ?? null,
    seriesTitle: params.seriesTitle,
    author: params.author ?? null,
    description: params.description ?? null,
    targetCategoryFolder: params.targetCategoryFolder ?? null,
    chapters: params.chapters,
  });
}

export async function suwayomiGetDownloadQueue(): Promise<SuwayomiDownloadQueueSnapshot> {
  if (!isTauriRuntime()) {
    return {
      items: [],
      workerRunning: false,
      isScanning: false,
      queuedCount: 0,
      activeCount: 0,
      completedCount: 0,
      failedCount: 0,
      lastScan: null,
      lastError: null,
    };
  }
  return invoke<SuwayomiDownloadQueueSnapshot>("suwayomi_get_download_queue");
}

export async function suwayomiCancelQueuedDownload(
  queueId: string
): Promise<SuwayomiDownloadQueueSnapshot> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Suwayomi integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<SuwayomiDownloadQueueSnapshot>("suwayomi_cancel_queued_download", {
    queueId,
  });
}

export async function suwayomiCancelAllQueuedDownloads(): Promise<SuwayomiDownloadQueueSnapshot> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Suwayomi integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<SuwayomiDownloadQueueSnapshot>("suwayomi_cancel_all_queued_downloads");
}

export async function suwayomiClearFinishedDownloads(): Promise<SuwayomiDownloadQueueSnapshot> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Suwayomi integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<SuwayomiDownloadQueueSnapshot>("suwayomi_clear_finished_downloads");
}

export async function suwayomiGetSeriesLink(
  seriesId: number
): Promise<SuwayomiSeriesLinkDto | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  return invoke<SuwayomiSeriesLinkDto | null>("suwayomi_get_series_link", {
    seriesId,
  });
}

export async function suwayomiListLinkedSeries(): Promise<SuwayomiSeriesLinkDto[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<SuwayomiSeriesLinkDto[]>("suwayomi_list_linked_series");
}

export async function suwayomiLinkSeries(params: {
  seriesId: number;
  mangaId: number;
  sourceId: string;
  mangaTitle: string;
}): Promise<SuwayomiSeriesLinkDto> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Suwayomi integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<SuwayomiSeriesLinkDto>("suwayomi_link_series", {
    seriesId: params.seriesId,
    mangaId: params.mangaId,
    sourceId: params.sourceId,
    mangaTitle: params.mangaTitle,
  });
}

export async function suwayomiUnlinkSeries(seriesId: number): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke("suwayomi_unlink_series", { seriesId });
}

export async function suwayomiCheckSeriesUpdates(
  seriesId: number
): Promise<SuwayomiSeriesUpdateDto> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Suwayomi integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<SuwayomiSeriesUpdateDto>("suwayomi_check_series_updates", {
    seriesId,
  });
}

export async function suwayomiCheckAllUpdates(): Promise<SuwayomiSeriesUpdateDto[]> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Suwayomi integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<SuwayomiSeriesUpdateDto[]>("suwayomi_check_all_updates");
}

export async function anilistGetStatus(): Promise<AniListAccountStatusDto> {
  if (!isTauriRuntime()) {
    return {
      connected: false,
      clientId: "",
      viewerId: null,
      viewerName: null,
      viewerUrl: null,
      autoSyncEnabled: true,
    };
  }
  return invoke<AniListAccountStatusDto>("anilist_get_status");
}

export async function anilistBeginOAuthLogin(): Promise<string> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("AniList sign-in requires the Olive Reader desktop app.")
    );
  }
  return invoke<string>("anilist_begin_oauth_login");
}

export async function anilistConnect(params: {
  accessToken: string;
  clientId?: string | null;
}): Promise<AniListAccountStatusDto> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("AniList integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<AniListAccountStatusDto>("anilist_connect", {
    accessToken: params.accessToken,
    clientId: params.clientId ?? null,
  });
}

export async function anilistDisconnect(): Promise<AniListAccountStatusDto> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("AniList integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<AniListAccountStatusDto>("anilist_disconnect");
}

export async function anilistSetGlobalAutoSync(
  enabled: boolean
): Promise<AniListAccountStatusDto> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("AniList integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<AniListAccountStatusDto>("anilist_set_global_auto_sync", {
    enabled,
  });
}

export async function anilistSearchMedia(
  query: string
): Promise<AniListMediaSearchItem[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<AniListMediaSearchItem[]>("anilist_search_media", { query });
}

export async function anilistGetSeriesLink(
  seriesId: number
): Promise<AniListSeriesLinkDto | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  return invoke<AniListSeriesLinkDto | null>("anilist_get_series_link", {
    seriesId,
  });
}

export async function anilistGetBookSeriesLink(
  bookId: number
): Promise<AniListSeriesLinkDto | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  return invoke<AniListSeriesLinkDto | null>("anilist_get_book_series_link", {
    bookId,
  });
}

export async function anilistListLinkedSeries(): Promise<AniListSeriesLinkDto[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<AniListSeriesLinkDto[]>("anilist_list_linked_series");
}

export async function anilistLinkSeries(params: {
  seriesId: number;
  anilistMediaId: number;
  mediaTitle: string;
  mediaFormat: string;
  totalChapters?: number | null;
  totalVolumes?: number | null;
  syncUnit?: AniListSyncUnit | null;
  autoSync: boolean;
  remoteStatus?: AniListRemoteStatus | null;
  initialSyncedProgress?: number | null;
}): Promise<AniListSeriesLinkDto> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("AniList integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<AniListSeriesLinkDto>("anilist_link_series", {
    seriesId: params.seriesId,
    anilistMediaId: params.anilistMediaId,
    mediaTitle: params.mediaTitle,
    mediaFormat: params.mediaFormat,
    totalChapters: params.totalChapters ?? null,
    totalVolumes: params.totalVolumes ?? null,
    syncUnit: params.syncUnit ?? null,
    autoSync: params.autoSync,
    remoteStatus: params.remoteStatus ?? null,
    initialSyncedProgress: params.initialSyncedProgress ?? null,
  });
}

export async function anilistUpdateSeriesLink(params: {
  seriesId: number;
  autoSync?: boolean | null;
  syncUnit?: AniListSyncUnit | null;
  remoteStatus?: AniListRemoteStatus | null;
}): Promise<AniListSeriesLinkDto> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("AniList integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<AniListSeriesLinkDto>("anilist_update_series_link", {
    seriesId: params.seriesId,
    autoSync: params.autoSync ?? null,
    syncUnit: params.syncUnit ?? null,
    remoteStatus: params.remoteStatus ?? null,
  });
}

export async function anilistUnlinkSeries(seriesId: number): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke("anilist_unlink_series", { seriesId });
}

export async function anilistSyncSeriesNow(
  seriesId: number
): Promise<AniListSyncResultDto> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("AniList integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<AniListSyncResultDto>("anilist_sync_series_now", {
    seriesId,
  });
}

export async function suwayomiRuntimeStatus(): Promise<SuwayomiRuntimeStatus> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Suwayomi integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<SuwayomiRuntimeStatus>("suwayomi_runtime_status");
}

export async function suwayomiInstallBundled(): Promise<SuwayomiRuntimeStatus> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Built-in Suwayomi requires the Olive Reader desktop app.")
    );
  }
  return invoke<SuwayomiRuntimeStatus>("suwayomi_install_bundled");
}

export async function suwayomiStartBundled(): Promise<SuwayomiRuntimeStatus> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Built-in Suwayomi requires the Olive Reader desktop app.")
    );
  }
  return invoke<SuwayomiRuntimeStatus>("suwayomi_start_bundled");
}

export async function suwayomiStopBundled(): Promise<SuwayomiRuntimeStatus> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Built-in Suwayomi requires the Olive Reader desktop app.")
    );
  }
  return invoke<SuwayomiRuntimeStatus>("suwayomi_stop_bundled");
}

export async function suwayomiUninstallBundled(): Promise<SuwayomiRuntimeStatus> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Built-in Suwayomi requires the Olive Reader desktop app.")
    );
  }
  return invoke<SuwayomiRuntimeStatus>("suwayomi_uninstall_bundled");
}

export async function suwayomiGetExtensionRepos(): Promise<string[]> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Suwayomi integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<string[]>("suwayomi_get_extension_repos");
}

export async function suwayomiSetExtensionRepos(repos: string[]): Promise<string[]> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Suwayomi integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<string[]>("suwayomi_set_extension_repos", { repos });
}

export async function suwayomiListExtensions(
  refresh = false
): Promise<SuwayomiExtensionDto[]> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Suwayomi integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<SuwayomiExtensionDto[]>("suwayomi_list_extensions", { refresh });
}

export async function suwayomiToggleExtension(
  pkgName: string,
  install: boolean
): Promise<boolean> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Suwayomi integration requires the Olive Reader desktop app.")
    );
  }
  return invoke<boolean>("suwayomi_toggle_extension", { pkgName, install });
}

export interface SeriesMetadataDetailsDto {
  series: SeriesSummary;
  commonAuthor: string | null;
  hasMixedAuthors: boolean;
  shelfIds: number[];
  partialShelfIds: number[];
}

export interface UpdateSeriesMetadataInput {
  seriesId: number;
  name: string;
  categorySlug?: string | null;
  author?: string | null;
  applyAuthor: boolean;
  description?: string | null;
  applyDescription: boolean;
  readingStatus?: "keep" | "unread" | "reading" | "completed" | null;
  addTags?: string[] | null;
  addShelfIds?: number[] | null;
  removeShelfIds?: number[] | null;
  coverBookId?: number | null;
  applyCoverBookId?: boolean;
  coverBookIds?: number[] | null;
  applyCoverBookIds?: boolean;
}

export async function setSeriesCoverBook(
  seriesId: number,
  bookId: number | null
): Promise<SeriesSummary> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("This action requires the Olive Reader desktop app.")
    );
  }
  return invoke<SeriesSummary>("set_series_cover_book", {
    seriesId,
    bookId,
  });
}

export async function setSeriesCoverBooks(
  seriesId: number,
  bookIds: number[]
): Promise<SeriesSummary> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("This action requires the Olive Reader desktop app.")
    );
  }
  return invoke<SeriesSummary>("set_series_cover_books", {
    seriesId,
    bookIds,
  });
}

export async function getSeriesMetadataDetails(
  seriesId: number
): Promise<SeriesMetadataDetailsDto> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("This action requires the Olive Reader desktop app.")
    );
  }
  return invoke<SeriesMetadataDetailsDto>("get_series_metadata_details", {
    seriesId,
  });
}

export async function updateSeriesMetadata(
  input: UpdateSeriesMetadataInput
): Promise<SeriesSummary> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("This action requires the Olive Reader desktop app.")
    );
  }
  return invoke<SeriesSummary>("update_series_metadata", {
    seriesId: input.seriesId,
    name: input.name,
    categorySlug: input.categorySlug ?? null,
    author: input.author ?? null,
    applyAuthor: input.applyAuthor,
    description: input.description ?? null,
    applyDescription: input.applyDescription,
    readingStatus: input.readingStatus ?? null,
    addTags: input.addTags ?? null,
    addShelfIds: input.addShelfIds ?? null,
    removeShelfIds: input.removeShelfIds ?? null,
    coverBookId: input.coverBookId ?? null,
    applyCoverBookId: input.applyCoverBookId ?? false,
    coverBookIds: input.coverBookIds ?? null,
    applyCoverBookIds: input.applyCoverBookIds ?? false,
  });
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return window.btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = window.atob(base64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function copyMangaPageImage(
  bookId: number,
  entryPath: string
): Promise<void> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Copying manga images requires the Olive Reader desktop app.")
    );
  }

  try {
    await invoke<void>("copy_manga_page_to_clipboard", { bookId, entryPath });
    return;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err ?? "");
    if (!message.includes("UNSUPPORTED_IMAGE_FORMAT")) {
      throw err;
    }
  }

  // Fallback for formats not decoded natively by the Rust `image` crate (e.g. AVIF):
  // decode at full native resolution in WebView2, re-encode losslessly as PNG, and
  // pass the PNG bytes to Rust to place both PNG and CF_DIBV5 on the Windows clipboard.
  const payload = await invoke<{ mimeType: string; dataBase64: string }>(
    "read_manga_page",
    { bookId, entryPath }
  );
  const rawBlob = new Blob([base64ToBytes(payload.dataBase64)], {
    type: payload.mimeType || "application/octet-stream",
  });
  const bitmap = await createImageBitmap(rawBlob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Unable to initialize 2D canvas for lossless PNG conversion.");
    }
    ctx.drawImage(bitmap, 0, 0);
    const pngBlob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/png")
    );
    if (!pngBlob) {
      throw new Error("Failed to encode lossless PNG image.");
    }
    const pngBuffer = await pngBlob.arrayBuffer();
    const pngBase64 = arrayBufferToBase64(pngBuffer);
    await invoke<void>("copy_png_bytes_to_clipboard", { pngBase64 });
  } finally {
    bitmap.close();
  }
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

export async function setMangaCoverOffset(
  bookId: number,
  coverOffset: boolean
): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke("set_manga_cover_offset", { bookId, coverOffset });
}

export async function readMangaPageThumbnail(
  bookId: number,
  entryPath: string,
  maxHeight = 180
): Promise<string> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error("Thumbnails require the Olive Reader desktop runtime.")
    );
  }
  return invoke<string>("read_manga_page_thumbnail", {
    bookId,
    entryPath,
    maxHeight,
  });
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
    ".manga-chapters-dropdown",
  ];
  if (options?.includeReaderDrawer) {
    selectors.push(".reader-drawer");
  }
  return Boolean(document.querySelector(selectors.join(", ")));
}
