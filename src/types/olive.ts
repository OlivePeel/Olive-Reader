export type ThemeId =
  | "parchment-olive"
  | "aged-sepia"
  | "candlelight-dusk"
  | "midnight-ink";

export type BookLayoutMode = "spread" | "single" | "scroll";
export type LibraryCardSize = "small" | "medium" | "large" | "xlarge";
export type MangaDirection = "rtl" | "ltr";
export type MangaLayoutMode = "spread" | "single" | "webtoon";
export type SortMode = "recent-added" | "title" | "recent-read";
export type ViewMode = "grid" | "list";

export type ReaderDrawerId =
  | "toc"
  | "search"
  | "annotations"
  | "appearance"
  | "info";

export type PortableFolderTarget =
  | "root"
  | "library"
  | "books_category"
  | "data"
  | "fonts"
  | "dictionaries"
  | "exports"
  | "logs";

export interface PortablePathsDto {
  root: string;
  libraryDir: string;
  dataDir: string;
  dbPath: string;
  settingsPath: string;
  coversDir: string;
  fontsDir: string;
  dictionariesDir: string;
  logsDir: string;
  webviewDir: string;
  isDevMode: boolean;
}

export interface AppSettings {
  theme: ThemeId;
  libraryCardSize: LibraryCardSize;
  bookLayout: BookLayoutMode;
  mangaDirection: MangaDirection;
  mangaLayout: MangaLayoutMode;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  zenRailAutoHide: boolean;
  onlineDictionaryEnabled: boolean;
  shortcuts: Record<string, string>;
}

export interface CategorySummary {
  id: number;
  name: string;
  slug: string;
  folderName: string;
  kind: "book" | "manga" | "comic" | "document" | string;
  sortOrder: number;
  isDefault: boolean;
  bookCount: number;
  icon?: string | null;
}

export interface DeleteCategoryResult {
  categoryId: number;
  movedBooksCount: number;
  fallbackCategoryName: string;
}

export interface BookListItem {
  id: number;
  title: string;
  author: string | null;
  seriesName: string | null;
  volumeNumber: number | null;
  categoryId: number;
  categoryName: string;
  categorySlug: string;
  categoryKind: "book" | "manga" | "comic" | "document" | string;
  format: string;
  relativePath: string;
  isFolder: boolean;
  fileSize: number;
  contentHash: string;
  hasCover: boolean;
  readingStatus: "unread" | "reading" | "completed" | string;
  progressPercent: number;
  lastReadAt: string | null;
  addedAt: string;
  missing: boolean;
  sourceId?: number | null;
  sourceLabel?: string | null;
}

export type LibrarySourceMode = "root" | "category" | "file";

export interface DetectedFileItem {
  name: string;
  path: string;
  format: string;
  fileSize: number;
  isImageFolder: boolean;
  suggestedCategorySlug: string | null;
}

export interface DetectedFolderNode {
  name: string;
  path: string;
  parentPath: string | null;
  depth: number;
  isImageFolder: boolean;
  directFileCount: number;
  totalFileCount: number;
  hasChildFolders: boolean;
  directFiles: DetectedFileItem[];
  suggestedCategorySlug: string | null;
}

export interface SelectionInspectionResult {
  folders: DetectedFolderNode[];
  standaloneFiles: DetectedFileItem[];
  singleRootFolder: DetectedFolderNode | null;
  totalViewableFiles: number;
  needsFolderAssignmentPopup: boolean;
}

export interface LinkLibraryItemInput {
  path: string;
  mode: LibrarySourceMode;
  categorySlug?: string | null;
  createCategoryName?: string | null;
  label?: string | null;
}

export interface BatchSkippedItem {
  sourcePath: string;
  relativePath: string;
  skippedReason: string | null;
}

export interface BatchLinkResult {
  createdSources: LibrarySourceDto[];
  skipped: BatchSkippedItem[];
  scan: ScanSummary;
}

export interface CopyLibraryItemInput {
  path: string;
  categorySlug?: string | null;
  createCategoryName?: string | null;
  seriesName?: string | null;
}

export interface BatchCopyResult {
  imported: BatchSkippedItem[];
  skipped: BatchSkippedItem[];
  scan: ScanSummary;
}

export interface LibrarySourceDto {
  id: number;
  label: string;
  rootPath: string;
  mode: LibrarySourceMode;
  categoryId: number | null;
  categoryName: string | null;
  categorySlug: string | null;
  categoryFolder: string | null;
  enabled: boolean;
  bookCount: number;
  createdAt: string;
  addedBookIds?: number[];
}

export interface BookListQuery {
  categorySlug?: string;
  status?: string;
  search?: string;
  sort?: SortMode;
  limit?: number;
}

export interface ScanSummary {
  added: number;
  updated: number;
  unchanged?: number;
  missing: number;
  total: number;
  categoriesFound: number;
  addedBookIds?: number[];
}

export interface BatchReadingProgressEntry {
  bookId: number;
  readingStatus: "unread" | "reading" | "completed";
  progressPercent: number;
}

export interface SeriesSummary {
  id: number;
  name: string;
  categoryId: number;
  categoryName: string;
  categorySlug: string;
  categoryKind: string;
  description: string | null;
  coverBookId: number | null;
  bookCount: number;
  completedCount: number;
  averageProgress: number;
  lastReadAt: string | null;
}

export interface ShelfSummary {
  id: number;
  name: string;
  description: string | null;
  sortOrder: number;
  bookCount: number;
  bookIds: number[];
}

export interface ReadingProgressDto {
  bookId: number;
  readingStatus: string;
  progressPercent: number;
  progressAnchor: string | null;
  lastReadAt: string;
}

export interface BookmarkDto {
  id: number;
  bookId: number;
  label: string;
  anchor: string;
  excerpt: string | null;
  createdAt: string;
}

export interface HighlightDto {
  id: number;
  bookId: number;
  color: string;
  quote: string;
  note: string | null;
  anchor: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReadingSessionDto {
  id: number;
  bookId: number;
  bookTitle: string;
  format: string;
  startedAt: string;
  endedAt: string;
  durationSeconds: number;
  pagesRead: number;
}

export interface BookReadingStatDto {
  bookId: number;
  title: string;
  author: string | null;
  format: string;
  categoryName: string;
  readingStatus: string;
  progressPercent: number;
  pageCount: number | null;
  totalPagesRead: number;
  lastReadAt: string | null;
}

export interface CategoryStatDto {
  name: string;
  slug: string;
  totalBooks: number;
  completedBooks: number;
  inProgressBooks: number;
  unreadBooks: number;
  pagesTurned: number;
  totalSizeBytes: number;
}

export interface SeriesStatDto {
  id: number;
  name: string;
  categoryName: string;
  totalBooks: number;
  completedBooks: number;
  inProgressBooks: number;
  averageProgress: number;
}

export interface FormatStatDto {
  format: string;
  count: number;
  totalSizeBytes: number;
}

export interface ReadingStatsDto {
  totalBooks: number;
  totalPages: number;
  booksCompleted: number;
  booksInProgress: number;
  booksUnread: number;
  completionRate: number;
  totalLibrarySizeBytes: number;
  categories: CategoryStatDto[];
  series: SeriesStatDto[];
  formats: FormatStatDto[];
  perBook: BookReadingStatDto[];
}

export interface ExportAnnotationsResult {
  filePath: string;
  format: string;
  content: string;
  bookmarkCount: number;
  highlightCount: number;
}

export const THEME_OPTIONS: ReadonlyArray<{
  id: ThemeId;
  name: string;
  mode: "light" | "dark";
  swatchPaper: string;
  swatchInk: string;
  swatchAccent: string;
}> = [
  {
    id: "parchment-olive",
    name: "Parchment & Olive",
    mode: "light",
    swatchPaper: "#EFE7D8",
    swatchInk: "#26211B",
    swatchAccent: "#4F623C",
  },
  {
    id: "aged-sepia",
    name: "Aged Sepia",
    mode: "light",
    swatchPaper: "#E6D6B8",
    swatchInk: "#2B2118",
    swatchAccent: "#5B5E34",
  },
  {
    id: "candlelight-dusk",
    name: "Candlelight Dusk",
    mode: "dark",
    swatchPaper: "#25201B",
    swatchInk: "#EAE0CE",
    swatchAccent: "#9BB17E",
  },
  {
    id: "midnight-ink",
    name: "Midnight Ink",
    mode: "dark",
    swatchPaper: "#1A1C19",
    swatchInk: "#E7E5DF",
    swatchAccent: "#95AF7A",
  },
];

export const LIBRARY_CARD_SIZE_OPTIONS: ReadonlyArray<{
  id: LibraryCardSize;
  label: string;
}> = [
  { id: "small", label: "Small" },
  { id: "medium", label: "Medium" },
  { id: "large", label: "Large" },
  { id: "xlarge", label: "XL" },
];

export const DEFAULT_SETTINGS: AppSettings = {
  theme: "parchment-olive",
  libraryCardSize: "medium",
  bookLayout: "spread",
  mangaDirection: "rtl",
  mangaLayout: "spread",
  fontFamily: "Literata",
  fontSize: 18,
  lineHeight: 1.65,
  zenRailAutoHide: false,
  onlineDictionaryEnabled: false,
  shortcuts: {
    openSearch: "Ctrl+F",
    openSettings: "Ctrl+,",
    toggleZenRail: "Z",
    nextPage: "ArrowRight",
    nextPageSecondary: "MouseForward",
    prevPage: "ArrowLeft",
    prevPageSecondary: "MouseBack",
    toggleToc: "T",
    toggleAppearance: "A",
    backToLibrary: "Escape",
  },
};
