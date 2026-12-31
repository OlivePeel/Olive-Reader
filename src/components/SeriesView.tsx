import { useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  ArrowLeft,
  BookOpen,
  Check,
  Download,
  Image,
  Layers,
  Link2,
  Link2Off,
  Pencil,
  Play,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import {
  anilistBeginOAuthLogin,
  anilistConnect,
  anilistGetSeriesLink,
  anilistGetStatus,
  anilistLinkSeries,
  anilistSearchMedia,
  anilistSyncSeriesNow,
  anilistUnlinkSeries,
  anilistUpdateSeriesLink,
  batchUpdateReadingProgress,
  formatFileSize,
  getBookCoverUrl,
  suwayomiCheckSeriesUpdates,
  suwayomiEnqueueDownloads,
  suwayomiGetSeriesLink,
  suwayomiLinkSeries,
  suwayomiSearchManga,
  suwayomiUnlinkSeries,
} from "../lib/ipc";
import { pickSeriesThumbnailForLoad } from "../lib/seriesThumbnail";
import type {
  AniListAccountStatusDto,
  AniListMediaSearchItem,
  AniListRemoteStatus,
  AniListSeriesLinkDto,
  AniListSyncUnit,
  BatchReadingProgressEntry,
  BookListItem,
  SeriesSummary,
  SuwayomiChapterItem,
  SuwayomiMangaItem,
  SuwayomiSeriesLinkDto,
  SuwayomiSeriesUpdateDto,
  ViewMode,
} from "../types/olive";
import type { ContextMenuTarget } from "./AppContextMenu";

export type { SeriesSummary };

export interface SeriesViewProps {
  series: SeriesSummary;
  books?: BookListItem[];
  viewMode?: ViewMode;
  coverVersion?: number;
  dataVersion?: number;
  onBack: () => void;
  onOpenBook: (book: BookListItem) => void;
  onEditBook?: (book: BookListItem) => void;
  onEditSeries?: (series: SeriesSummary) => void;
  onProgressUpdated?: () => void;
  onOpenContextMenu?: (
    event: ReactMouseEvent,
    target: ContextMenuTarget
  ) => void;
}

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function compareSeriesBooks(a: BookListItem, b: BookListItem): number {
  const aHasVol = a.volumeNumber !== null && Number.isFinite(a.volumeNumber);
  const bHasVol = b.volumeNumber !== null && Number.isFinite(b.volumeNumber);
  if (aHasVol && bHasVol && a.volumeNumber !== b.volumeNumber) {
    return (a.volumeNumber as number) - (b.volumeNumber as number);
  }
  if (aHasVol && !bHasVol) return -1;
  if (!aHasVol && bHasVol) return 1;
  return a.title.localeCompare(b.title, undefined, {
    numeric: true,
    sensitivity: "base",
  });
}

function formatVolumeBadge(volumeNumber: number | null, index: number): string {
  if (volumeNumber !== null && Number.isFinite(volumeNumber)) {
    const label = Number.isInteger(volumeNumber)
      ? String(volumeNumber)
      : volumeNumber.toFixed(1).replace(/\.0$/, "");
    return `Vol. ${label}`;
  }
  return `#${index + 1}`;
}

function pickContinueBook(sortedBooks: BookListItem[]): BookListItem | null {
  if (sortedBooks.length === 0) return null;

  // Prefer the most recently read book that is currently in progress.
  const inProgress = sortedBooks
    .filter(
      (b) =>
        (b.readingStatus === "reading" ||
          (b.progressPercent > 0 && b.progressPercent < 100)) &&
        b.readingStatus !== "completed"
    )
    .sort((a, b) => (b.lastReadAt ?? "").localeCompare(a.lastReadAt ?? ""));
  if (inProgress.length > 0) {
    return inProgress[0];
  }

  // Otherwise pick the first unread volume in series order.
  const firstUnread = sortedBooks.find((b) => b.readingStatus !== "completed");
  if (firstUnread) {
    return firstUnread;
  }

  return sortedBooks[0];
}

function formatChapterRangeLabel(chapters: SuwayomiChapterItem[]): string {
  if (chapters.length === 0) return "";
  const formatOne = (ch: SuwayomiChapterItem) =>
    Number.isFinite(ch.chapterNumber) && ch.chapterNumber >= 0
      ? `Ch. ${Number.isInteger(ch.chapterNumber) ? ch.chapterNumber : ch.chapterNumber}`
      : ch.name;
  if (chapters.length === 1) return formatOne(chapters[0]);
  return `${formatOne(chapters[0])} - ${formatOne(chapters[chapters.length - 1])}`;
}

const SERIES_BOOKS_SNAPSHOT_KEY = "olivereader-series-books-v1";

function readCachedSeriesBooks(seriesId: number): BookListItem[] | null {
  try {
    const raw = sessionStorage.getItem(SERIES_BOOKS_SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { seriesId?: unknown; books?: unknown };
    if (
      parsed &&
      parsed.seriesId === seriesId &&
      Array.isArray(parsed.books)
    ) {
      return parsed.books as BookListItem[];
    }
  } catch {
    // Ignore storage errors.
  }
  return null;
}

function writeCachedSeriesBooks(seriesId: number, books: BookListItem[]): void {
  try {
    sessionStorage.setItem(
      SERIES_BOOKS_SNAPSHOT_KEY,
      JSON.stringify({ seriesId, books })
    );
  } catch {
    // Ignore quota / storage errors.
  }
}

export function SeriesView({
  series,
  books: providedBooks,
  viewMode = "grid",
  coverVersion,
  dataVersion,
  onBack,
  onOpenBook,
  onEditBook,
  onEditSeries,
  onProgressUpdated,
  onOpenContextMenu,
}: SeriesViewProps) {
  const [fetchedBooks, setFetchedBooks] = useState<BookListItem[]>(() =>
    providedBooks === undefined ? readCachedSeriesBooks(series.id) ?? [] : []
  );
  const [loading, setLoading] = useState<boolean>(() =>
    providedBooks === undefined ? readCachedSeriesBooks(series.id) === null : false
  );
  const [error, setError] = useState<string | null>(null);
  const [updatingProgress, setUpdatingProgress] = useState<boolean>(false);
  const [heroCoverFailed, setHeroCoverFailed] = useState<boolean>(false);
  const [failedThumbIds, setFailedThumbIds] = useState<Record<number, boolean>>(
    {}
  );

  // Suwayomi update-check & linking state
  const [suwayomiLink, setSuwayomiLink] = useState<SuwayomiSeriesLinkDto | null>(null);

  // AniList tracking & per-series auto-sync state
  const [anilistStatus, setAniListStatus] = useState<AniListAccountStatusDto | null>(null);
  const [anilistLink, setAniListLink] = useState<AniListSeriesLinkDto | null>(null);
  const [showAniListPanel, setShowAniListPanel] = useState<boolean>(false);
  const [anilistQuery, setAniListQuery] = useState<string>(series.name);
  const [anilistResults, setAniListResults] = useState<AniListMediaSearchItem[]>([]);
  const [anilistSearching, setAniListSearching] = useState<boolean>(false);
  const [anilistAutoOnLink, setAniListAutoOnLink] = useState<boolean>(true);
  const [anilistBusy, setAniListBusy] = useState<boolean>(false);
  const [anilistTokenInput, setAniListTokenInput] = useState<string>("");
  const [anilistNotice, setAniListNotice] = useState<string | null>(null);
  const [anilistError, setAniListError] = useState<string | null>(null);

  useEffect(() => {
    setShowAniListPanel(false);
    setAniListQuery(series.name);
    setAniListResults([]);
    setAniListNotice(null);
    setAniListError(null);
    setAniListAutoOnLink(true);
  }, [series.id, series.name]);

  useEffect(() => {
    let cancelled = false;
    if (!isTauriRuntime()) return;
    anilistGetStatus()
      .then((st) => {
        if (!cancelled) setAniListStatus(st);
      })
      .catch(() => {});
    anilistGetSeriesLink(series.id)
      .then((link) => {
        if (!cancelled) setAniListLink(link);
      })
      .catch(() => {
        if (!cancelled) setAniListLink(null);
      });

    let unlisten: (() => void) | null = null;
    let unlistenAuth: (() => void) | null = null;
    listen<AniListSeriesLinkDto>("anilist-sync-updated", (event) => {
      if (!cancelled && event.payload.seriesId === series.id) {
        setAniListLink(event.payload);
      }
    })
      .then((stop) => {
        if (cancelled) stop();
        else unlisten = stop;
      })
      .catch(() => {});

    listen<AniListAccountStatusDto>("anilist-auth-updated", (event) => {
      if (!cancelled) {
        setAniListStatus(event.payload);
        setAniListTokenInput("");
        setAniListError(null);
        setAniListNotice(
          `Connected as ${event.payload.viewerName ?? "AniList user"}.`
        );
      }
    })
      .then((stop) => {
        if (cancelled) stop();
        else unlistenAuth = stop;
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      if (unlisten) unlisten();
      if (unlistenAuth) unlistenAuth();
    };
  }, [series.id, dataVersion]);

  const handleAniListSignIn = async () => {
    setAniListBusy(true);
    setAniListError(null);
    setAniListNotice(null);
    try {
      await anilistBeginOAuthLogin();
      setAniListNotice(
        "Browser opened — click Authorize on AniList. If AniList displays a token, paste it below."
      );
    } catch (err) {
      setAniListError(err instanceof Error ? err.message : String(err));
    } finally {
      setAniListBusy(false);
    }
  };

  const handleAniListConnectToken = async () => {
    const clean = anilistTokenInput.trim();
    if (!clean) {
      setAniListError("Paste your AniList access token first.");
      return;
    }
    setAniListBusy(true);
    setAniListError(null);
    setAniListNotice(null);
    try {
      const st = await anilistConnect({ accessToken: clean });
      setAniListStatus(st);
      setAniListTokenInput("");
      setAniListNotice(`Connected as ${st.viewerName ?? "AniList user"}.`);
    } catch (err) {
      setAniListError(err instanceof Error ? err.message : String(err));
    } finally {
      setAniListBusy(false);
    }
  };

  const handleAniListSearch = async (event?: React.FormEvent) => {
    event?.preventDefault();
    const trimmed = anilistQuery.trim();
    if (!trimmed) return;
    setAniListSearching(true);
    setAniListError(null);
    try {
      const items = await anilistSearchMedia(trimmed);
      setAniListResults(items);
    } catch (err) {
      setAniListError(err instanceof Error ? err.message : String(err));
    } finally {
      setAniListSearching(false);
    }
  };

  const handleAniListPickMedia = async (item: AniListMediaSearchItem) => {
    setAniListBusy(true);
    setAniListError(null);
    setAniListNotice(null);
    try {
      const isNovel =
        series.categoryKind.toLowerCase() === "book" || item.format === "NOVEL";
      const unit: AniListSyncUnit = isNovel ? "volumes" : "chapters";
      const initialProg = isNovel
        ? item.userProgressVolumes ?? 0
        : item.userProgress ?? 0;
      const linked = await anilistLinkSeries({
        seriesId: series.id,
        anilistMediaId: item.id,
        mediaTitle: item.title,
        mediaFormat: item.format,
        totalChapters: item.chapters,
        totalVolumes: item.volumes,
        syncUnit: unit,
        autoSync: anilistAutoOnLink,
        remoteStatus: (item.userListStatus as AniListRemoteStatus | null) ?? "CURRENT",
        initialSyncedProgress: initialProg,
      });
      setAniListLink(linked);
      setShowAniListPanel(false);
      setAniListResults([]);
      setAniListNotice(
        `Linked to "${item.title}" (auto-update ${linked.autoSync ? "On" : "Off"}).`
      );
    } catch (err) {
      setAniListError(err instanceof Error ? err.message : String(err));
    } finally {
      setAniListBusy(false);
    }
  };

  const handleAniListUpdateLink = async (patch: {
    autoSync?: boolean;
    syncUnit?: AniListSyncUnit;
    remoteStatus?: AniListRemoteStatus;
  }) => {
    if (!anilistLink) return;
    setAniListBusy(true);
    setAniListError(null);
    try {
      const updated = await anilistUpdateSeriesLink({
        seriesId: series.id,
        ...patch,
      });
      setAniListLink(updated);
    } catch (err) {
      setAniListError(err instanceof Error ? err.message : String(err));
    } finally {
      setAniListBusy(false);
    }
  };

  const handleAniListSyncNow = async () => {
    if (!anilistLink) return;
    setAniListBusy(true);
    setAniListError(null);
    setAniListNotice(null);
    try {
      const res = await anilistSyncSeriesNow(series.id);
      setAniListLink(res.link);
      setAniListNotice(res.message);
    } catch (err) {
      setAniListError(err instanceof Error ? err.message : String(err));
    } finally {
      setAniListBusy(false);
    }
  };

  const handleAniListUnlink = async () => {
    try {
      await anilistUnlinkSeries(series.id);
      setAniListLink(null);
      setAniListNotice(null);
      setAniListError(null);
    } catch (err) {
      setAniListError(err instanceof Error ? err.message : String(err));
    }
  };
  const [checkingUpdates, setCheckingUpdates] = useState<boolean>(false);
  const [updateCheck, setUpdateCheck] = useState<SuwayomiSeriesUpdateDto | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [updateQueuedNotice, setUpdateQueuedNotice] = useState<string | null>(null);
  const [enqueueingUpdates, setEnqueueingUpdates] = useState<boolean>(false);
  const [showLinkPanel, setShowLinkPanel] = useState<boolean>(false);
  const [linkQuery, setLinkQuery] = useState<string>(series.name);
  const [linkResults, setLinkResults] = useState<SuwayomiMangaItem[]>([]);
  const [linkSearching, setLinkSearching] = useState<boolean>(false);
  const [linkingMangaId, setLinkingMangaId] = useState<number | null>(null);

  useEffect(() => {
    setUpdateCheck(null);
    setUpdateError(null);
    setUpdateQueuedNotice(null);
    setShowLinkPanel(false);
    setLinkQuery(series.name);
    setLinkResults([]);
  }, [series.id, series.name]);

  useEffect(() => {
    let cancelled = false;
    if (!isTauriRuntime()) return;
    suwayomiGetSeriesLink(series.id)
      .then((link) => {
        if (!cancelled) setSuwayomiLink(link);
      })
      .catch(() => {
        if (!cancelled) setSuwayomiLink(null);
      });
    return () => {
      cancelled = true;
    };
  }, [series.id, dataVersion]);

  const handleCheckUpdates = async () => {
    if (!suwayomiLink || checkingUpdates) return;
    setCheckingUpdates(true);
    setUpdateError(null);
    setUpdateQueuedNotice(null);
    try {
      const result = await suwayomiCheckSeriesUpdates(series.id);
      setSuwayomiLink(result.link);
      setUpdateCheck(result);
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingUpdates(false);
    }
  };

  const handleDownloadNewChapters = async () => {
    if (!suwayomiLink || !updateCheck || updateCheck.newChapters.length === 0 || enqueueingUpdates) {
      return;
    }
    setEnqueueingUpdates(true);
    setUpdateError(null);
    try {
      const chaptersToQueue = updateCheck.newChapters.map((ch) => ({
        chapterId: ch.id,
        name: ch.name,
        chapterNumber: ch.chapterNumber,
      }));
      await suwayomiEnqueueDownloads({
        mangaId: suwayomiLink.suwayomiMangaId,
        sourceId: suwayomiLink.suwayomiSourceId,
        seriesTitle: series.name,
        author: updateCheck.author,
        description: updateCheck.description ?? series.description,
        targetCategoryFolder: suwayomiLink.categoryFolder,
        chapters: chaptersToQueue,
      });
      setUpdateQueuedNotice(
        `Queued ${chaptersToQueue.length} new chapter${chaptersToQueue.length === 1 ? "" : "s"} for download. Your library will auto-rescan when finished.`
      );
      setUpdateCheck(null);
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : String(err));
    } finally {
      setEnqueueingUpdates(false);
    }
  };

  const handleUnlinkSuwayomi = async () => {
    try {
      await suwayomiUnlinkSeries(series.id);
      setSuwayomiLink(null);
      setUpdateCheck(null);
      setUpdateError(null);
      setUpdateQueuedNotice(null);
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSearchLink = async (event?: React.FormEvent) => {
    event?.preventDefault();
    const trimmed = linkQuery.trim();
    if (!trimmed) return;
    setLinkSearching(true);
    setUpdateError(null);
    try {
      const res = await suwayomiSearchManga({
        sourceId: "all",
        query: trimmed,
        page: 1,
        mode: "POPULAR",
      });
      setLinkResults(res.mangas.slice(0, 12));
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : String(err));
    } finally {
      setLinkSearching(false);
    }
  };

  const handlePickLinkResult = async (manga: SuwayomiMangaItem) => {
    setLinkingMangaId(manga.id);
    setUpdateError(null);
    try {
      const linked = await suwayomiLinkSeries({
        seriesId: series.id,
        mangaId: manga.id,
        sourceId: manga.sourceId,
        mangaTitle: manga.title,
      });
      setSuwayomiLink(linked);
      setShowLinkPanel(false);
      setLinkResults([]);
      setUpdateCheck(null);
      setUpdateQueuedNotice(`Linked to "${manga.title}". Click Check for New Chapters to scan for updates.`);
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : String(err));
    } finally {
      setLinkingMangaId(null);
    }
  };

  useEffect(() => {
    if (providedBooks !== undefined) {
      setFetchedBooks([]);
      setLoading(false);
      setError(null);
      return;
    }
    const cached = readCachedSeriesBooks(series.id);
    setFetchedBooks(cached ?? []);
    setLoading(cached === null);
    setError(null);
  }, [series.id, providedBooks]);

  useEffect(() => {
    if (providedBooks !== undefined) {
      setLoading(false);
      setError(null);
      return;
    }

    let cancelled = false;
    setError(null);

    (async () => {
      if (!isTauriRuntime()) {
        if (!cancelled) {
          setFetchedBooks([]);
          setLoading(false);
        }
        return;
      }
      try {
        const result = await invoke<BookListItem[]>("list_series_books", {
          seriesId: series.id,
        });
        if (!cancelled) {
          setFetchedBooks(result);
          writeCachedSeriesBooks(series.id, result);
        }
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : "Failed to load series volumes."
          );
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [series.id, providedBooks, coverVersion, dataVersion]);

  const sortedBooks = useMemo(() => {
    const source = providedBooks ?? fetchedBooks;
    return [...source].sort(compareSeriesBooks);
  }, [providedBooks, fetchedBooks]);

  const continueTarget = useMemo(
    () => pickContinueBook(sortedBooks),
    [sortedBooks]
  );

  const completedCount = useMemo(
    () => sortedBooks.filter((b) => b.readingStatus === "completed").length,
    [sortedBooks]
  );

  const overallProgress = useMemo(() => {
    if (sortedBooks.length === 0) return Math.round(series.averageProgress);
    const sum = sortedBooks.reduce(
      (acc, b) =>
        acc +
        (b.readingStatus === "completed"
          ? 100
          : Math.min(100, Math.max(0, b.progressPercent))),
      0
    );
    return Math.round(sum / sortedBooks.length);
  }, [sortedBooks, series.averageProgress]);

  const customCoverIdsKey = (series.customCoverBookIds ?? []).join(",");
  const pickedHeroBookId = useMemo(() => {
    return pickSeriesThumbnailForLoad(series);
    // Re-pick when opening a different series, changing its selected pool, or reloading data.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [series.id, series.coverBookId, customCoverIdsKey, dataVersion]);

  const heroBookId = useMemo(() => {
    if (pickedHeroBookId !== null) return pickedHeroBookId;
    const withCover = sortedBooks.find((b) => b.hasCover);
    return withCover ? withCover.id : null;
  }, [pickedHeroBookId, sortedBooks]);

  useEffect(() => {
    setHeroCoverFailed(false);
    setFailedThumbIds({});
  }, [series.id, heroBookId, coverVersion]);

  const heroHasImage = heroBookId !== null && !heroCoverFailed;

  const applyProgressEntries = async (entries: BatchReadingProgressEntry[]) => {
    if (entries.length === 0 || updatingProgress) return;
    setUpdatingProgress(true);
    setError(null);
    const snapshot = fetchedBooks;
    const byId = new Map(entries.map((e) => [e.bookId, e]));
    setFetchedBooks((prev) =>
      prev.map((b) => {
        const patch = byId.get(b.id);
        if (!patch) return b;
        return {
          ...b,
          readingStatus: patch.readingStatus,
          progressPercent: patch.progressPercent,
        };
      })
    );
    try {
      await batchUpdateReadingProgress(entries);
      onProgressUpdated?.();
    } catch (err) {
      setFetchedBooks(snapshot);
      setError(
        err instanceof Error ? err.message : "Failed to update reading progress."
      );
    } finally {
      setUpdatingProgress(false);
    }
  };

  const handleToggleCompleted = (book: BookListItem) => {
    const nextCompleted = book.readingStatus !== "completed";
    void applyProgressEntries([
      {
        bookId: book.id,
        readingStatus: nextCompleted ? "completed" : "unread",
        progressPercent: nextCompleted ? 100 : 0,
      },
    ]);
  };

  const handleMarkSeriesThrough = (throughIndex: number) => {
    const entries: BatchReadingProgressEntry[] = [];
    sortedBooks.forEach((b, idx) => {
      if (throughIndex >= 0 && idx <= throughIndex) {
        if (b.readingStatus !== "completed") {
          entries.push({ bookId: b.id, readingStatus: "completed", progressPercent: 100 });
        }
      } else if (b.readingStatus === "completed") {
        // Only reset completed volumes after throughIndex; preserve in-progress reading positions.
        entries.push({ bookId: b.id, readingStatus: "unread", progressPercent: 0 });
      }
    });
    void applyProgressEntries(entries);
  };

  const seriesThroughValue = useMemo(() => {
    let lastCompleted = -1;
    for (let i = 0; i < sortedBooks.length; i += 1) {
      if (sortedBooks[i].readingStatus === "completed") {
        if (i === lastCompleted + 1) {
          lastCompleted = i;
        } else {
          return "__custom__";
        }
      }
    }
    return lastCompleted >= 0 ? String(lastCompleted) : "";
  }, [sortedBooks]);

  return (
    <section
      aria-label={`Series: ${series.name}`}
      style={{
        display: "flex",
        flexDirection: "column",
        borderRadius: 0,
      }}
    >
      <div className="series-sticky-bar">
        <button type="button" className="btn" onClick={onBack}>
          <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />
          Back to Library
        </button>

        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span className="desk-meta">
            {series.categoryName} / {sortedBooks.length || series.bookCount}{" "}
            {(sortedBooks.length || series.bookCount) === 1
              ? "volume"
              : "volumes"}
          </span>
          {onEditSeries && (
            <button
              type="button"
              className="btn"
              onClick={() => onEditSeries(series)}
            >
              <Pencil size={13} strokeWidth={1.75} aria-hidden="true" />
              Edit Series
            </button>
          )}
        </div>
      </div>

      <div className="series-view-body">
        {/* Series Hero Card */}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "204px 1fr",
            gap: 24,
            padding: 22,
            backgroundColor: "var(--bg-surface)",
            border: "1px solid var(--border-subtle)",
            borderRadius: 0,
          }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div
              className="book-cover"
              data-kind={series.categoryKind}
              style={{
                width: 204,
                height: 306,
                aspectRatio: "auto",
                padding: heroHasImage ? 0 : "14px 12px 12px 18px",
                border: "1px solid var(--border-subtle)",
                overflow: "hidden",
                borderRadius: 0,
              }}
            >
              {heroHasImage && heroBookId !== null ? (
                <img
                  src={getBookCoverUrl(heroBookId, coverVersion)}
                  alt={`${series.name} series cover`}
                  onError={() => setHeroCoverFailed(true)}
                  style={{
                    width: "100%",
                    height: "100%",
                    objectFit: "cover",
                    display: "block",
                    borderRadius: 0,
                  }}
                />
              ) : (
                <>
                  <span className="book-cover-format">SERIES</span>
                  <div>
                    <div className="book-cover-title">{series.name}</div>
                    <div className="book-cover-series" style={{ marginTop: 6 }}>
                      {series.categoryName}
                    </div>
                  </div>
                </>
              )}
            </div>
            {onEditSeries && (
              <button
                type="button"
                className="btn"
                style={{ width: 204, height: 28, fontSize: 11, justifyContent: "center" }}
                onClick={() => onEditSeries(series)}
              >
                <Image size={12} strokeWidth={1.75} aria-hidden="true" />
                Change Thumbnail
              </button>
            )}
          </div>

        <div
          style={{
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            minWidth: 0,
            gap: 12,
          }}
        >
          <div>
            <div
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                padding: "2px 8px",
                marginBottom: 8,
                border: "1px solid var(--border-subtle)",
                backgroundColor: "var(--bg-page)",
                fontSize: 11,
                fontWeight: 600,
                letterSpacing: "0.06em",
                textTransform: "uppercase",
                color: "var(--ink-secondary)",
                borderRadius: 0,
              }}
            >
              <Layers size={12} strokeWidth={1.75} aria-hidden="true" />
              {series.categoryName}
            </div>

            <h1
              style={{
                margin: "0 0 8px",
                fontFamily: "var(--font-serif)",
                fontSize: 26,
                fontWeight: 600,
                lineHeight: 1.2,
                color: "var(--ink-primary)",
              }}
            >
              {series.name}
            </h1>

            {series.description && (
              <p
                style={{
                  margin: "0 0 12px",
                  fontSize: 13,
                  lineHeight: 1.55,
                  color: "var(--ink-secondary)",
                  maxWidth: 720,
                }}
              >
                {series.description}
              </p>
            )}
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                fontSize: 12,
                color: "var(--ink-secondary)",
              }}
            >
              <span>
                {completedCount} of {sortedBooks.length || series.bookCount}{" "}
                completed
              </span>
              <span style={{ fontVariantNumeric: "tabular-nums" }}>
                {overallProgress}% overall
              </span>
            </div>

            <div className="progress-track" style={{ height: 6, borderRadius: 0 }}>
              <div
                className="progress-fill"
                style={{
                  width: `${Math.min(100, Math.max(0, overallProgress))}%`,
                  borderRadius: 0,
                }}
              />
            </div>

            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                gap: 10,
                marginTop: 4,
              }}
            >
              <button
                type="button"
                className="btn btn-primary"
                disabled={!continueTarget}
                onClick={() => {
                  if (continueTarget) onOpenBook(continueTarget);
                }}
              >
                <Play size={14} strokeWidth={1.75} aria-hidden="true" />
                {continueTarget && continueTarget.progressPercent > 0
                  ? "Continue Series"
                  : "Start Series"}
              </button>

              {suwayomiLink ? (
                <>
                  <button
                    type="button"
                    className="btn"
                    disabled={checkingUpdates}
                    onClick={() => void handleCheckUpdates()}
                    title={`Linked to "${suwayomiLink.mangaTitle}" in Suwayomi`}
                  >
                    <RefreshCw size={13} strokeWidth={1.75} aria-hidden="true" />
                    {checkingUpdates ? "Checking..." : "Check for New Chapters"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-icon"
                    title={`Unlink from Suwayomi (${suwayomiLink.mangaTitle})`}
                    aria-label="Unlink from Suwayomi"
                    onClick={() => void handleUnlinkSuwayomi()}
                  >
                    <Link2Off size={13} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn"
                  onClick={() => setShowLinkPanel((prev) => !prev)}
                >
                  <Link2 size={13} strokeWidth={1.75} aria-hidden="true" />
                  Link to Suwayomi
                </button>
              )}

              {anilistLink ? (
                <button
                  type="button"
                  className={`btn ${anilistLink.autoSync ? "btn-active" : ""}`}
                  disabled={anilistBusy}
                  aria-pressed={anilistLink.autoSync}
                  title={`Toggle automatic AniList updates for "${anilistLink.mediaTitle}"`}
                  onClick={() =>
                    void handleAniListUpdateLink({ autoSync: !anilistLink.autoSync })
                  }
                >
                  AniList Auto: {anilistLink.autoSync ? "On" : "Off"}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn"
                  onClick={() => setShowAniListPanel((prev) => !prev)}
                >
                  <Link2 size={13} strokeWidth={1.75} aria-hidden="true" />
                  Link to AniList
                </button>
              )}

              {continueTarget && (
                <span className="desk-meta">
                  Next up: {continueTarget.title}
                </span>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Inline Suwayomi Link Panel */}
      {showLinkPanel && !suwayomiLink && (
        <div
          style={{
            padding: 16,
            border: "1px solid var(--border-subtle)",
            backgroundColor: "var(--bg-surface)",
            display: "flex",
            flexDirection: "column",
            gap: 12,
            borderRadius: 0,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span style={{ fontSize: 13, fontWeight: 600, color: "var(--ink-primary)" }}>
              Link "{series.name}" to a Suwayomi manga
            </span>
            <button
              type="button"
              className="btn btn-icon btn-ghost"
              style={{ width: 26, height: 26 }}
              onClick={() => setShowLinkPanel(false)}
              aria-label="Close link panel"
            >
              <X size={13} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>
          <form onSubmit={(e) => void handleSearchLink(e)} style={{ display: "flex", gap: 8 }}>
            <div className="search-field" style={{ flex: 1 }}>
              <Search size={14} strokeWidth={1.75} className="search-field-icon" aria-hidden="true" />
              <input
                type="search"
                className="search-input"
                placeholder="Search manga title across installed sources..."
                value={linkQuery}
                onChange={(e) => setLinkQuery(e.target.value)}
              />
            </div>
            <button type="submit" className="btn btn-primary" disabled={linkSearching}>
              {linkSearching ? "Searching..." : "Search"}
            </button>
          </form>
          {linkResults.length > 0 && (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                border: "1px solid var(--border-subtle)",
                backgroundColor: "var(--bg-page)",
                maxHeight: 260,
                overflowY: "auto",
                borderRadius: 0,
              }}
            >
              {linkResults.map((item, idx) => (
                <div
                  key={`${item.sourceId}-${item.id}`}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 12,
                    padding: "8px 12px",
                    borderBottom:
                      idx < linkResults.length - 1 ? "1px solid var(--border-subtle)" : "none",
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      style={{
                        fontSize: 13,
                        fontWeight: 600,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {item.title}
                    </div>
                    <div className="desk-meta" style={{ fontSize: 11 }}>
                      {item.author ? `${item.author} · ` : ""}Source #{item.sourceId}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ height: 28, fontSize: 12 }}
                    disabled={linkingMangaId !== null}
                    onClick={() => void handlePickLinkResult(item)}
                  >
                    {linkingMangaId === item.id ? "Linking..." : "Link"}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Inline AniList Link Panel */}
      {showAniListPanel && !anilistLink && (
        <div
          style={{
            padding: 16,
            border: "1px solid var(--border-subtle)",
            backgroundColor: "var(--bg-surface)",
            display: "flex",
            flexDirection: "column",
            gap: 12,
            borderRadius: 0,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span style={{ fontSize: 13, fontWeight: 600, color: "var(--ink-primary)" }}>
              Link "{series.name}" to AniList
            </span>
            <button
              type="button"
              className="btn btn-icon btn-ghost"
              style={{ width: 26, height: 26 }}
              onClick={() => setShowAniListPanel(false)}
              aria-label="Close AniList link panel"
            >
              <X size={13} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>

          {!anilistStatus?.connected ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div className="desk-meta" style={{ fontSize: 12 }}>
                Sign in with AniList first to search and link this series.
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={anilistBusy}
                  onClick={() => void handleAniListSignIn()}
                >
                  {anilistBusy ? "Opening AniList..." : "Sign in with AniList"}
                </button>
                <input
                  type="password"
                  className="search-input"
                  style={{ flex: "1 1 220px", paddingLeft: 10, height: 32 }}
                  placeholder="Paste token from AniList (if shown)..."
                  aria-label="AniList access token"
                  value={anilistTokenInput}
                  onChange={(e) => {
                    setAniListTokenInput(e.target.value);
                    setAniListError(null);
                    setAniListNotice(null);
                  }}
                />
                <button
                  type="button"
                  className="btn"
                  style={{ height: 32 }}
                  disabled={anilistBusy || !anilistTokenInput.trim()}
                  onClick={() => void handleAniListConnectToken()}
                >
                  Connect
                </button>
              </div>
              {anilistNotice && (
                <div className="desk-meta" role="status" style={{ fontSize: 12, color: "var(--ink-primary)" }}>
                  {anilistNotice}
                </div>
              )}
            </div>
          ) : (
            <>
              <form onSubmit={(e) => void handleAniListSearch(e)} style={{ display: "flex", gap: 8 }}>
                <div className="search-field" style={{ flex: 1 }}>
                  <Search size={14} strokeWidth={1.75} className="search-field-icon" aria-hidden="true" />
                  <input
                    type="search"
                    className="search-input"
                    placeholder="Search manga or light novel on AniList..."
                    value={anilistQuery}
                    onChange={(e) => setAniListQuery(e.target.value)}
                  />
                </div>
                <button type="submit" className="btn btn-primary" disabled={anilistSearching}>
                  {anilistSearching ? "Searching..." : "Search AniList"}
                </button>
              </form>

              <label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--ink-primary)", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={anilistAutoOnLink}
                  onChange={(e) => setAniListAutoOnLink(e.target.checked)}
                />
                Auto-update AniList when I finish chapters or volumes
              </label>
            </>
          )}

          {anilistError && (
            <div className="desk-meta" role="alert" style={{ color: "var(--ink-primary)" }}>
              {anilistError}
            </div>
          )}

          {anilistResults.length > 0 && (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                border: "1px solid var(--border-subtle)",
                backgroundColor: "var(--bg-page)",
                maxHeight: 260,
                overflowY: "auto",
                borderRadius: 0,
              }}
            >
              {anilistResults.map((item, idx) => (
                <div
                  key={item.id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 12,
                    padding: "8px 12px",
                    borderBottom:
                      idx < anilistResults.length - 1 ? "1px solid var(--border-subtle)" : "none",
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      style={{
                        fontSize: 13,
                        fontWeight: 600,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {item.title}
                    </div>
                    <div className="desk-meta" style={{ fontSize: 11 }}>
                      {item.format}
                      {item.chapters ? ` · ${item.chapters} ch` : ""}
                      {item.volumes ? ` · ${item.volumes} vol` : ""}
                      {item.userListStatus ? ` · On list: ${item.userListStatus} (${item.userProgress ?? 0})` : ""}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ height: 28, fontSize: 12 }}
                    disabled={anilistBusy}
                    onClick={() => void handleAniListPickMedia(item)}
                  >
                    Link
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Linked AniList Tracking Bar */}
      {anilistLink && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 10,
            padding: "10px 14px",
            border: "1px solid var(--border-subtle)",
            backgroundColor: "var(--bg-surface)",
            fontSize: 12,
            borderRadius: 0,
          }}
        >
          <div style={{ minWidth: 0, flex: "1 1 220px" }}>
            <div style={{ fontWeight: 600, color: "var(--ink-primary)" }}>
              AniList: {anilistLink.mediaTitle}
            </div>
            <div className="desk-meta" style={{ fontSize: 11 }}>
              {anilistLink.lastSyncedProgress > 0
                ? `Synced ${anilistLink.syncUnit === "volumes" ? "Vol." : "Ch."} ${anilistLink.lastSyncedProgress}`
                : "Not synced yet"}
              {anilistLink.autoSync ? " · Auto-update enabled" : " · Auto-update paused"}
              {anilistNotice ? ` · ${anilistNotice}` : ""}
            </div>
            {(anilistError || anilistLink.lastError) && (
              <div className="desk-meta" role="alert" style={{ fontSize: 11, color: "var(--ink-primary)", marginTop: 2 }}>
                {anilistError ?? anilistLink.lastError}
              </div>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <button
              type="button"
              className={`btn ${anilistLink.autoSync ? "btn-active" : ""}`}
              style={{ height: 28, fontSize: 12 }}
              disabled={anilistBusy}
              aria-pressed={anilistLink.autoSync}
              onClick={() =>
                void handleAniListUpdateLink({ autoSync: !anilistLink.autoSync })
              }
            >
              Auto-Update: {anilistLink.autoSync ? "On" : "Off"}
            </button>
            <select
              className="select-field"
              style={{ height: 28, fontSize: 12 }}
              aria-label="AniList tracking unit"
              value={anilistLink.syncUnit}
              disabled={anilistBusy}
              onChange={(e) =>
                void handleAniListUpdateLink({
                  syncUnit: e.target.value as AniListSyncUnit,
                })
              }
            >
              <option value="chapters">Chapters</option>
              <option value="volumes">Volumes</option>
            </select>
            <select
              className="select-field"
              style={{ height: 28, fontSize: 12 }}
              aria-label="AniList list status"
              value={anilistLink.remoteStatus}
              disabled={anilistBusy}
              onChange={(e) =>
                void handleAniListUpdateLink({
                  remoteStatus: e.target.value as AniListRemoteStatus,
                })
              }
            >
              <option value="CURRENT">Reading</option>
              <option value="COMPLETED">Completed</option>
              <option value="PAUSED">Paused</option>
              <option value="DROPPED">Dropped</option>
              <option value="PLANNING">Planning</option>
              <option value="REPEATING">Rereading</option>
            </select>
            <button
              type="button"
              className="btn"
              style={{ height: 28, fontSize: 12 }}
              disabled={anilistBusy || !anilistStatus?.connected}
              onClick={() => void handleAniListSyncNow()}
            >
              <RefreshCw size={12} strokeWidth={1.75} aria-hidden="true" />
              Sync Now
            </button>
            <button
              type="button"
              className="btn btn-icon btn-ghost"
              style={{ width: 28, height: 28 }}
              title="Unlink from AniList"
              aria-label="Unlink from AniList"
              onClick={() => void handleAniListUnlink()}
            >
              <Link2Off size={13} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {/* Suwayomi Update Status Banner */}
      {(updateCheck || updateError || updateQueuedNotice) && (
        <div
          role={updateError ? "alert" : "status"}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 12,
            padding: "12px 16px",
            border: "1px solid var(--border-strong)",
            borderLeft: updateError || (updateCheck && updateCheck.newChapters.length > 0)
              ? "3px solid var(--accent)"
              : "1px solid var(--border-subtle)",
            backgroundColor: "var(--bg-surface)",
            fontSize: 13,
            color: "var(--ink-primary)",
            borderRadius: 0,
          }}
        >
          <div style={{ minWidth: 0, flex: 1 }}>
            {updateError ? (
              <span>Suwayomi update error: {updateError}</span>
            ) : updateQueuedNotice ? (
              <span>{updateQueuedNotice}</span>
            ) : updateCheck && updateCheck.newChapters.length > 0 ? (
              <span>
                <strong>
                  {updateCheck.newChapters.length} new chapter
                  {updateCheck.newChapters.length === 1 ? "" : "s"} available
                </strong>
                {" "}({formatChapterRangeLabel(updateCheck.newChapters)})
              </span>
            ) : updateCheck ? (
              <span className="desk-meta">
                Up to date — all {updateCheck.remoteChapterCount} chapters are in your library.
              </span>
            ) : null}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {updateCheck && updateCheck.newChapters.length > 0 && !updateError && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={enqueueingUpdates}
                onClick={() => void handleDownloadNewChapters()}
              >
                <Download size={13} strokeWidth={1.75} aria-hidden="true" />
                {enqueueingUpdates
                  ? "Queueing..."
                  : `Download ${updateCheck.newChapters.length} New`}
              </button>
            )}
            <button
              type="button"
              className="btn btn-icon btn-ghost"
              style={{ width: 26, height: 26 }}
              aria-label="Dismiss update message"
              onClick={() => {
                setUpdateCheck(null);
                setUpdateError(null);
                setUpdateQueuedNotice(null);
              }}
            >
              <X size={13} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {/* Volume / Chapter List */}
      <div>
        <div className="series-list-header">
          <h2 className="section-heading" style={{ margin: 0 }}>
            Volumes & Chapters
          </h2>

          {sortedBooks.length > 0 && (
            <div className="series-bulk-controls">
              {sortedBooks.length > 1 && (
                <label className="series-through-label">
                  <span>Read through:</span>
                  <select
                    className="select-field"
                    style={{ height: 28, fontSize: 12, maxWidth: 220 }}
                    value={seriesThroughValue}
                    disabled={updatingProgress}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val === "__custom__") return;
                      handleMarkSeriesThrough(
                        val === "" ? -1 : Number.parseInt(val, 10)
                      );
                    }}
                  >
                    <option value="">None (all unread)</option>
                    {seriesThroughValue === "__custom__" && (
                      <option value="__custom__" disabled>
                        Custom selection
                      </option>
                    )}
                    {sortedBooks.map((vol, idx) => (
                      <option key={vol.id} value={String(idx)}>
                        {formatVolumeBadge(vol.volumeNumber, idx)} — {vol.title}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <button
                type="button"
                className="btn"
                style={{ height: 28, padding: "0 10px", fontSize: 12 }}
                disabled={updatingProgress || completedCount === sortedBooks.length}
                onClick={() => handleMarkSeriesThrough(sortedBooks.length - 1)}
              >
                <Check size={13} strokeWidth={2} aria-hidden="true" />
                Mark All Read
              </button>

              {completedCount > 0 && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ height: 28, padding: "0 8px", fontSize: 12 }}
                  disabled={updatingProgress}
                  onClick={() => handleMarkSeriesThrough(-1)}
                >
                  Reset
                </button>
              )}
            </div>
          )}
        </div>

        {error && (
          <div
            role="alert"
            style={{
              padding: "10px 12px",
              marginBottom: 12,
              border: "1px solid var(--border-strong)",
              backgroundColor: "var(--bg-surface)",
              fontSize: 13,
              color: "var(--ink-primary)",
              borderRadius: 0,
            }}
          >
            {error}
          </div>
        )}

        {loading ? (
          <div
            style={{
              padding: 20,
              border: "1px solid var(--border-subtle)",
              backgroundColor: "var(--bg-surface)",
              fontSize: 13,
              color: "var(--ink-secondary)",
              borderRadius: 0,
            }}
          >
            Loading series volumes...
          </div>
        ) : sortedBooks.length === 0 ? (
          <div
            style={{
              padding: 20,
              border: "1px solid var(--border-subtle)",
              backgroundColor: "var(--bg-surface)",
              fontSize: 13,
              color: "var(--ink-secondary)",
              borderRadius: 0,
            }}
          >
            No volumes are currently indexed in this series.
          </div>
        ) : viewMode === "grid" ? (
          <div className="book-grid">
            {sortedBooks.map((book, idx) => {
              const pct =
                book.readingStatus === "completed"
                  ? 100
                  : Math.min(100, Math.max(0, Math.round(book.progressPercent)));
              const showThumb = book.hasCover && !failedThumbIds[book.id];
              const isContinueTarget = continueTarget?.id === book.id;
              const isCompleted = book.readingStatus === "completed";

              return (
                <div
                  key={book.id}
                  className="book-card"
                  style={{
                    borderColor: isContinueTarget ? "var(--accent)" : undefined,
                  }}
                  onContextMenu={(e) => {
                    if (!onOpenContextMenu) return;
                    e.preventDefault();
                    e.stopPropagation();
                    onOpenContextMenu(e, { kind: "book", book });
                  }}
                >
                  {onEditBook && (
                    <button
                      type="button"
                      className="book-card-edit-btn"
                      title="Edit Metadata & Cover"
                      aria-label={`Edit metadata for ${book.title}`}
                      onClick={() => onEditBook(book)}
                    >
                      <Pencil size={12} strokeWidth={1.75} aria-hidden="true" />
                    </button>
                  )}

                  <button
                    type="button"
                    className="book-card-edit-btn"
                    style={{
                      left: onEditBook ? 44 : 14,
                      opacity: isCompleted ? 1 : undefined,
                      backgroundColor: isCompleted ? "var(--accent)" : undefined,
                      borderColor: isCompleted ? "var(--accent)" : undefined,
                      color: isCompleted ? "var(--accent-ink)" : undefined,
                    }}
                    aria-pressed={isCompleted}
                    aria-label={
                      isCompleted
                        ? `Mark ${book.title} as unread`
                        : `Mark ${book.title} as completed`
                    }
                    title={isCompleted ? "Mark as unread" : "Mark as completed"}
                    disabled={updatingProgress}
                    onClick={() => handleToggleCompleted(book)}
                  >
                    <Check size={12} strokeWidth={2} aria-hidden="true" />
                  </button>

                  <button
                    type="button"
                    className="book-card-trigger"
                    onClick={() => onOpenBook(book)}
                  >
                    <div
                      className={`book-cover ${showThumb ? "has-image" : ""}`}
                      data-kind={book.categoryKind}
                    >
                      {showThumb ? (
                        <>
                          <img
                            className="book-cover-img"
                            src={getBookCoverUrl(book.id, coverVersion)}
                            alt={`${book.title} cover`}
                            loading="lazy"
                            onError={() =>
                              setFailedThumbIds((prev) => ({
                                ...prev,
                                [book.id]: true,
                              }))
                            }
                          />
                          <span className="book-cover-format">
                            {formatVolumeBadge(book.volumeNumber, idx)}
                          </span>
                        </>
                      ) : (
                        <>
                          <span className="book-cover-format">
                            {formatVolumeBadge(book.volumeNumber, idx)}
                          </span>
                          <div>
                            <div className="book-cover-title">{book.title}</div>
                            {book.author && (
                              <div
                                className="book-cover-series"
                                style={{ marginTop: 6 }}
                              >
                                {book.author}
                              </div>
                            )}
                          </div>
                        </>
                      )}

                      {isCompleted && (
                        <span
                          style={{
                            position: "absolute",
                            right: 8,
                            bottom: 8,
                            zIndex: 2,
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 4,
                            padding: "2px 6px",
                            border: "1px solid var(--accent)",
                            backgroundColor: "var(--accent)",
                            color: "var(--accent-ink)",
                            fontSize: 10,
                            fontWeight: 600,
                            letterSpacing: "0.05em",
                            textTransform: "uppercase",
                            borderRadius: 0,
                          }}
                        >
                          <Check size={10} strokeWidth={2.25} aria-hidden="true" />
                          Read
                        </span>
                      )}
                    </div>

                    <div className="book-card-body">
                      <span className="book-card-title" title={book.title}>
                        {book.title}
                      </span>
                      <div className="book-card-meta">
                        <span style={{ fontVariantNumeric: "tabular-nums" }}>
                          {book.format.toUpperCase()} ·{" "}
                          {pct > 0 ? `${pct}% read` : "Unread"}
                        </span>
                        <span>{formatFileSize(book.fileSize)}</span>
                      </div>
                      {pct > 0 && (
                        <div className="progress-track" style={{ marginTop: 4 }}>
                          <div
                            className="progress-fill"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      )}
                    </div>
                  </button>
                </div>
              );
            })}
          </div>
        ) : (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              border: "1px solid var(--border-subtle)",
              backgroundColor: "var(--bg-surface)",
              borderRadius: 0,
            }}
          >
            {sortedBooks.map((book, idx) => {
              const pct =
                book.readingStatus === "completed"
                  ? 100
                  : Math.min(100, Math.max(0, Math.round(book.progressPercent)));
              const showThumb = book.hasCover && !failedThumbIds[book.id];
              const isContinueTarget = continueTarget?.id === book.id;

              return (
                <div
                  key={book.id}
                  onContextMenu={(e) => {
                    if (!onOpenContextMenu) return;
                    e.preventDefault();
                    e.stopPropagation();
                    onOpenContextMenu(e, { kind: "book", book });
                  }}
                  style={{
                    display: "grid",
                    gridTemplateColumns: "var(--series-vol-thumb-w, 94px) 1fr auto",
                    alignItems: "center",
                    gap: 18,
                    padding: "14px 16px",
                    borderBottom:
                      idx < sortedBooks.length - 1
                        ? "1px solid var(--border-subtle)"
                        : "none",
                    borderLeft: isContinueTarget
                      ? "3px solid var(--accent)"
                      : "3px solid transparent",
                    backgroundColor: isContinueTarget
                      ? "var(--bg-page)"
                      : "transparent",
                    borderRadius: 0,
                  }}
                >
                  {/* Volume Cover Thumbnail */}
                  <button
                    type="button"
                    onClick={() => onOpenBook(book)}
                    aria-label={`Open ${book.title}`}
                    style={{
                      width: "var(--series-vol-thumb-w, 94px)",
                      height: "var(--series-vol-thumb-h, 140px)",
                      padding: 0,
                      border: "1px solid var(--border-subtle)",
                      backgroundColor: "var(--bg-page)",
                      display: "grid",
                      placeItems: "center",
                      overflow: "hidden",
                      flexShrink: 0,
                      cursor: "pointer",
                      borderRadius: 0,
                    }}
                  >
                    {showThumb ? (
                      <img
                        src={getBookCoverUrl(book.id, coverVersion)}
                        alt=""
                        onError={() =>
                          setFailedThumbIds((prev) => ({
                            ...prev,
                            [book.id]: true,
                          }))
                        }
                        style={{
                          width: "100%",
                          height: "100%",
                          objectFit: "cover",
                          display: "block",
                          borderRadius: 0,
                        }}
                      />
                    ) : (
                      <span
                        style={{
                          fontSize: 10,
                          fontWeight: 600,
                          color: "var(--ink-secondary)",
                          textTransform: "uppercase",
                        }}
                      >
                        {book.format}
                      </span>
                    )}
                  </button>

                  {/* Volume Metadata & Progress */}
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 7,
                      minWidth: 0,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        flexWrap: "wrap",
                        gap: 8,
                        minWidth: 0,
                      }}
                    >
                      <span
                        style={{
                          padding: "2px 6px",
                          border: "1px solid var(--border-subtle)",
                          backgroundColor: "var(--bg-rail)",
                          fontSize: 11,
                          fontWeight: 600,
                          fontVariantNumeric: "tabular-nums",
                          color: "var(--ink-primary)",
                          flexShrink: 0,
                          borderRadius: 0,
                        }}
                      >
                        {formatVolumeBadge(book.volumeNumber, idx)}
                      </span>

                      <button
                        type="button"
                        onClick={() => onOpenBook(book)}
                        style={{
                          border: 0,
                          padding: 0,
                          background: "transparent",
                          fontFamily: "var(--font-serif)",
                          fontSize: "var(--series-vol-title-size, 16.5px)",
                          fontWeight: 600,
                          lineHeight: 1.3,
                          color: "var(--ink-primary)",
                          textAlign: "left",
                          cursor: "pointer",
                        }}
                      >
                        {book.title}
                      </button>

                      {book.readingStatus === "completed" && (
                        <span
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 4,
                            padding: "1px 6px",
                            border: "1px solid var(--accent)",
                            backgroundColor: "var(--accent-soft)",
                            fontSize: 10,
                            fontWeight: 600,
                            textTransform: "uppercase",
                            color: "var(--ink-primary)",
                            flexShrink: 0,
                            borderRadius: 0,
                          }}
                        >
                          <Check size={11} strokeWidth={2} aria-hidden="true" />
                          Completed
                        </span>
                      )}
                    </div>

                    <div
                      style={{
                        display: "flex",
                        flexWrap: "wrap",
                        alignItems: "center",
                        gap: 10,
                        fontSize: 12,
                        color: "var(--ink-secondary)",
                      }}
                    >
                      {book.author && <span>{book.author}</span>}
                      <span>{book.format.toUpperCase()}</span>
                      <span>{formatFileSize(book.fileSize)}</span>
                      <span style={{ fontVariantNumeric: "tabular-nums" }}>
                        {pct > 0 ? `${pct}% read` : "Unread"}
                      </span>
                    </div>

                    <div
                      className="progress-track"
                      style={{ maxWidth: 360, height: 4, borderRadius: 0 }}
                    >
                      <div
                        className="progress-fill"
                        style={{ width: `${pct}%`, borderRadius: 0 }}
                      />
                    </div>
                  </div>

                  {/* Row Actions */}
                  <div
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      flexWrap: "wrap",
                      justifyContent: "flex-end",
                    }}
                  >
                    <button
                      type="button"
                      className={
                        book.readingStatus === "completed"
                          ? "btn btn-active"
                          : "btn"
                      }
                      aria-pressed={book.readingStatus === "completed"}
                      disabled={updatingProgress}
                      title={
                        book.readingStatus === "completed"
                          ? "Mark as unread"
                          : "Mark as completed"
                      }
                      onClick={() => handleToggleCompleted(book)}
                    >
                      <Check size={14} strokeWidth={2} aria-hidden="true" />
                      {book.readingStatus === "completed" ? "Read" : "Mark Read"}
                    </button>

                    {onEditBook && (
                      <button
                        type="button"
                        className="btn btn-icon"
                        aria-label={`Edit metadata for ${book.title}`}
                        title="Edit Metadata"
                        onClick={() => onEditBook(book)}
                      >
                        <Pencil size={14} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    )}

                    <button
                      type="button"
                      className={isContinueTarget ? "btn btn-primary" : "btn"}
                      onClick={() => onOpenBook(book)}
                    >
                      <BookOpen size={14} strokeWidth={1.75} aria-hidden="true" />
                      {pct > 0 && book.readingStatus !== "completed"
                        ? "Resume"
                        : "Read"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
      </div>
    </section>
  );
}
