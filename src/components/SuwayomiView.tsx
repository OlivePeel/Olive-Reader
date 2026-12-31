import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  AlertTriangle,
  ArrowDownUp,
  ArrowLeft,
  BookOpen,
  Check,
  Download,
  Plus,
  RefreshCw,
  Search,
  Server,
  Trash2,
  X,
} from "lucide-react";
import {
  formatFileSize,
  isModalOverlayOpen,
  isTauriRuntime,
  suwayomiCancelAllQueuedDownloads,
  suwayomiCancelQueuedDownload,
  suwayomiCheckAllUpdates,
  suwayomiCheckSeriesUpdates,
  suwayomiClearFinishedDownloads,
  suwayomiEnqueueDownloads,
  suwayomiFetchThumbnail,
  suwayomiGetDownloadQueue,
  suwayomiGetExtensionRepos,
  suwayomiGetMangaDetails,
  suwayomiInstallBundled,
  suwayomiListExtensions,
  suwayomiListLinkedSeries,
  suwayomiListSources,
  suwayomiRuntimeStatus,
  suwayomiSearchManga,
  suwayomiSetExtensionRepos,
  suwayomiStartBundled,
  suwayomiTestConnection,
  suwayomiToggleExtension,
  suwayomiUnlinkSeries,
} from "../lib/ipc";
import type {
  AppSettings,
  CategorySummary,
  SuwayomiBatchDownloadResult,
  SuwayomiChapterItem,
  SuwayomiDownloadQueueSnapshot,
  SuwayomiExtensionDto,
  SuwayomiMangaItem,
  SuwayomiQueuedDownloadItem,
  SuwayomiRuntimeProgressEvent,
  SuwayomiRuntimeStatus,
  SuwayomiSeriesLinkDto,
  SuwayomiSeriesUpdateDto,
  SuwayomiServerInfo,
  SuwayomiSourceDto,
} from "../types/olive";

export interface SuwayomiViewProps {
  settings: AppSettings;
  categories: CategorySummary[];
  queueSnapshot?: SuwayomiDownloadQueueSnapshot | null;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onBack: () => void;
  onDownloaded: (result: SuwayomiBatchDownloadResult) => void;
}

const THUMBNAIL_CACHE_LIMIT = 120;
const thumbnailCache = new Map<string, string>();

function SuwayomiCover({ url, alt }: { url: string | null; alt: string }) {
  const [src, setSrc] = useState<string | null>(() =>
    url ? thumbnailCache.get(url) ?? null : null
  );

  useEffect(() => {
    if (!url) {
      setSrc(null);
      return;
    }
    const cached = thumbnailCache.get(url);
    if (cached) {
      setSrc(cached);
      return;
    }
    let cancelled = false;
    suwayomiFetchThumbnail(url)
      .then((dataUrl) => {
        if (cancelled) return;
        thumbnailCache.set(url, dataUrl);
        if (thumbnailCache.size > THUMBNAIL_CACHE_LIMIT) {
          const oldestKey = thumbnailCache.keys().next().value as string | undefined;
          if (oldestKey) thumbnailCache.delete(oldestKey);
        }
        setSrc(dataUrl);
      })
      .catch(() => {
        if (!cancelled) setSrc(null);
      });
    return () => {
      cancelled = true;
    };
  }, [url]);

  if (!src) {
    return (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "grid",
          placeItems: "center",
          backgroundColor: "var(--bg-page)",
          color: "var(--ink-secondary)",
          borderRadius: 0,
        }}
      >
        <BookOpen size={20} strokeWidth={1.5} aria-hidden="true" />
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      style={{
        width: "100%",
        height: "100%",
        objectFit: "cover",
        display: "block",
        borderRadius: 0,
      }}
    />
  );
}

function formatChapterLabel(ch: SuwayomiChapterItem): string {
  const trimmed = ch.name.trim();
  if (trimmed) return trimmed;
  if (Number.isFinite(ch.chapterNumber) && ch.chapterNumber >= 0) {
    return `Chapter ${ch.chapterNumber}`;
  }
  return `Chapter #${ch.id}`;
}

function compareChaptersForDisplay(
  a: SuwayomiChapterItem,
  b: SuwayomiChapterItem,
  order: "asc" | "desc"
): number {
  const aValid = Number.isFinite(a.chapterNumber) && a.chapterNumber >= 0;
  const bValid = Number.isFinite(b.chapterNumber) && b.chapterNumber >= 0;
  if (aValid && bValid) {
    const diff = order === "asc"
      ? a.chapterNumber - b.chapterNumber
      : b.chapterNumber - a.chapterNumber;
    if (diff !== 0) return diff;
    return order === "asc" ? a.id - b.id : b.id - a.id;
  }
  if (aValid && !bValid) return -1;
  if (!aValid && bValid) return 1;
  return order === "asc" ? a.id - b.id : b.id - a.id;
}

function queueItemProgressPct(item: SuwayomiQueuedDownloadItem): number {
  if (item.status === "done") return 100;
  if (item.status === "packing") return 100;
  if (item.pageCount <= 0) return 0;
  return Math.min(100, Math.round((item.pageIndex / item.pageCount) * 100));
}

function formatQueueItemStatus(item: SuwayomiQueuedDownloadItem): string {
  switch (item.status) {
    case "queued":
      return "Queued";
    case "fetching_pages":
      return "Fetching pages...";
    case "downloading":
      return item.pageCount > 0
        ? `Page ${item.pageIndex}/${item.pageCount}`
        : "Downloading...";
    case "packing":
      return "Packing CBZ...";
    case "done":
      return "Downloaded";
    case "error":
      return "Failed";
    case "cancelled":
      return "Cancelled";
  }
}

function isLocalSuwayomiSource(src: SuwayomiSourceDto): boolean {
  return (
    src.id === "0" ||
    src.lang.toLowerCase() === "localsourcelang" ||
    src.name.toLowerCase() === "local source"
  );
}

export function SuwayomiView({
  settings,
  categories,
  queueSnapshot,
  onUpdateSettings,
  onBack,
}: SuwayomiViewProps) {
  const [activeTab, setActiveTab] = useState<"browse" | "updates" | "downloads" | "extensions">(() => {
    try {
      const saved = sessionStorage.getItem("olivereader-suwayomi-tab-v1");
      if (
        saved === "browse" ||
        saved === "updates" ||
        saved === "downloads" ||
        saved === "extensions"
      ) {
        return saved;
      }
    } catch {
      // Ignore storage unavailability.
    }
    return "browse";
  });

  useEffect(() => {
    try {
      sessionStorage.setItem("olivereader-suwayomi-tab-v1", activeTab);
    } catch {
      // Ignore storage unavailability.
    }
  }, [activeTab]);
  const [showConfig, setShowConfig] = useState<boolean>(false);

  // Updates tab state
  const [linkedSeries, setLinkedSeries] = useState<SuwayomiSeriesLinkDto[]>([]);
  const [updateResults, setUpdateResults] = useState<Record<number, SuwayomiSeriesUpdateDto>>({});
  const [checkingAllUpdates, setCheckingAllUpdates] = useState<boolean>(false);
  const [checkingSeriesId, setCheckingSeriesId] = useState<number | null>(null);
  const [updatesNotice, setUpdatesNotice] = useState<string | null>(null);

  const [runtimeStatus, setRuntimeStatus] = useState<SuwayomiRuntimeStatus | null>(null);
  const [runtimeProgress, setRuntimeProgress] =
    useState<SuwayomiRuntimeProgressEvent | null>(null);
  const [installingBundled, setInstallingBundled] = useState<boolean>(false);
  const [startingBundled, setStartingBundled] = useState<boolean>(false);

  const [urlInput, setUrlInput] = useState<string>(
    settings.suwayomiUrl || "http://127.0.0.1:4567"
  );
  const [userInput, setUserInput] = useState<string>(settings.suwayomiUsername);
  const [passInput, setPassInput] = useState<string>(settings.suwayomiPassword);
  const [serverInfo, setServerInfo] = useState<SuwayomiServerInfo | null>(null);
  const [connecting, setConnecting] = useState<boolean>(false);

  // Browse / Search state
  const [sources, setSources] = useState<SuwayomiSourceDto[]>([]);
  const [selectedSourceId, setSelectedSourceId] = useState<string>("all");
  const [browseMode, setBrowseMode] = useState<"POPULAR" | "LATEST">("POPULAR");
  const [query, setQuery] = useState<string>("");
  const [results, setResults] = useState<SuwayomiMangaItem[]>([]);
  const [page, setPage] = useState<number>(1);
  const [hasNextPage, setHasNextPage] = useState<boolean>(false);
  const [searching, setSearching] = useState<boolean>(false);

  // Series detail / chapter download state
  const [selectedManga, setSelectedManga] = useState<SuwayomiMangaItem | null>(null);
  const [chapters, setChapters] = useState<SuwayomiChapterItem[]>([]);
  const [chapterSortOrder, setChapterSortOrder] = useState<"asc" | "desc">("asc");
  const [loadingDetails, setLoadingDetails] = useState<boolean>(false);
  const [selectedChapterIds, setSelectedChapterIds] = useState<Set<number>>(new Set());

  // Extensions tab state
  const [repos, setRepos] = useState<string[]>([]);
  const [repoInput, setRepoInput] = useState<string>("");
  const [repoBusy, setRepoBusy] = useState<boolean>(false);
  const [extensions, setExtensions] = useState<SuwayomiExtensionDto[]>([]);
  const [extFilter, setExtFilter] = useState<string>("");
  const [loadingExtensions, setLoadingExtensions] = useState<boolean>(false);
  const [togglingPkg, setTogglingPkg] = useState<string | null>(null);

  const defaultMangaFolder = useMemo(() => {
    const mangaCat = categories.find(
      (c) =>
        c.kind.toLowerCase() === "manga" ||
        c.slug.toLowerCase() === "manga" ||
        c.folderName.toLowerCase() === "manga"
    );
    return mangaCat?.folderName ?? categories[0]?.folderName ?? "Manga";
  }, [categories]);

  const [targetFolder, setTargetFolder] = useState<string>(defaultMangaFolder);
  const [enqueueing, setEnqueueing] = useState<boolean>(false);
  const [queuedNotice, setQueuedNotice] = useState<string | null>(null);
  const [localQueue, setLocalQueue] = useState<SuwayomiDownloadQueueSnapshot | null>(null);

  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchSeqRef = useRef(0);
  const hasAutoLoadedRef = useRef(false);

  const hasOnlineSources = useMemo(
    () => sources.some((s) => !isLocalSuwayomiSource(s)),
    [sources]
  );

  const latestSupported = useMemo(() => {
    if (selectedSourceId === "all") {
      const pool = hasOnlineSources
        ? sources.filter((s) => !isLocalSuwayomiSource(s))
        : sources;
      return pool.some((s) => s.supportsLatest);
    }
    return sources.find((s) => s.id === selectedSourceId)?.supportsLatest ?? true;
  }, [hasOnlineSources, selectedSourceId, sources]);

  const queue = queueSnapshot ?? localQueue;
  const activeOrQueuedCount =
    (queue?.activeCount ?? 0) + (queue?.queuedCount ?? 0);
  const activeQueueItem = useMemo(
    () =>
      queue?.items.find((i) =>
        ["fetching_pages", "downloading", "packing"].includes(i.status)
      ) ?? null,
    [queue]
  );

  const isBusy = installingBundled;

  useEffect(() => {
    if (!categories.some((c) => c.folderName === targetFolder)) {
      setTargetFolder(defaultMangaFolder);
    }
  }, [categories, defaultMangaFolder, targetFolder]);

  // Listen for bundled runtime install/start progress and fetch initial queue if parent did not supply one.
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlistenRt: (() => void) | null = null;
    let unlistenQueue: (() => void) | null = null;
    let cancelled = false;

    if (queueSnapshot === undefined) {
      suwayomiGetDownloadQueue()
        .then((snap) => {
          if (!cancelled) setLocalQueue(snap);
        })
        .catch(() => {});

      listen<SuwayomiDownloadQueueSnapshot>("suwayomi-queue-updated", (event) => {
        if (!cancelled) setLocalQueue(event.payload);
      })
        .then((stop) => {
          if (cancelled) stop();
          else unlistenQueue = stop;
        })
        .catch(() => {});
    }

    listen<SuwayomiRuntimeProgressEvent>("suwayomi-runtime-progress", (event) => {
      if (!cancelled) setRuntimeProgress(event.payload);
    })
      .then((stop) => {
        if (cancelled) stop();
        else unlistenRt = stop;
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      if (unlistenRt) unlistenRt();
      if (unlistenQueue) unlistenQueue();
    };
  }, [queueSnapshot]);

  // Only intercept Escape to step back from an open manga detail view into search results,
  // never stealing Escape from Settings/Modals/Inputs.
  useEffect(() => {
    if (!selectedManga || activeTab !== "browse" || isBusy) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (isModalOverlayOpen()) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      setSelectedManga(null);
      setQueuedNotice(null);
      setErrorMessage(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeTab, isBusy, selectedManga]);

  const loadSourcesAndInfo = useCallback(async () => {
    const [info, fetchedSources] = await Promise.all([
      suwayomiTestConnection(),
      suwayomiListSources(),
    ]);
    setServerInfo(info);
    setSources(fetchedSources);
    setShowConfig(false);
    setSelectedSourceId((prev) =>
      prev !== "all" && !fetchedSources.some((s) => s.id === prev) ? "all" : prev
    );
  }, []);

  const loadExtensionData = useCallback(async (refresh = false) => {
    setLoadingExtensions(true);
    setErrorMessage(null);
    try {
      const [loadedRepos, loadedExts] = await Promise.all([
        suwayomiGetExtensionRepos().catch(() => [] as string[]),
        suwayomiListExtensions(refresh),
      ]);
      setRepos(loadedRepos);
      setExtensions(loadedExts);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingExtensions(false);
    }
  }, []);

  // Initial startup depending on bundled vs external mode.
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;

    const bootstrap = async () => {
      setErrorMessage(null);
      if (settings.suwayomiMode === "external") {
        if (!settings.suwayomiUrl.trim()) {
          setShowConfig(true);
          return;
        }
        setConnecting(true);
        try {
          await loadSourcesAndInfo();
        } catch (err) {
          if (!cancelled) {
            setErrorMessage(err instanceof Error ? err.message : String(err));
            setShowConfig(true);
          }
        } finally {
          if (!cancelled) setConnecting(false);
        }
        return;
      }

      // Bundled portable engine mode
      setShowConfig(false);
      try {
        const st = await suwayomiRuntimeStatus();
        if (cancelled) return;
        setRuntimeStatus(st);

        if (!st.installed) {
          return;
        }

        if (!st.running) {
          setStartingBundled(true);
          const started = await suwayomiStartBundled();
          if (cancelled) return;
          setRuntimeStatus(started);
          setStartingBundled(false);
        }

        setConnecting(true);
        await loadSourcesAndInfo();
      } catch (err) {
        if (!cancelled) {
          setErrorMessage(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) {
          setStartingBundled(false);
          setConnecting(false);
        }
      }
    };

    void bootstrap();
    return () => {
      cancelled = true;
    };
    // Run on view mount and mode switch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.suwayomiMode]);

  useEffect(() => {
    if (activeTab === "extensions" && serverInfo && !showConfig) {
      void loadExtensionData(false);
    }
    if (activeTab === "updates") {
      suwayomiListLinkedSeries()
        .then((list) => setLinkedSeries(list))
        .catch(() => {});
    }
  }, [activeTab, serverInfo, showConfig, loadExtensionData]);

  const totalNewUpdatesCount = useMemo(
    () =>
      Object.values(updateResults).reduce(
        (sum, r) => sum + (r.error ? 0 : r.newChapters.length),
        0
      ),
    [updateResults]
  );

  const handleCheckAllUpdates = async () => {
    if (checkingAllUpdates) return;
    setCheckingAllUpdates(true);
    setErrorMessage(null);
    setUpdatesNotice(null);
    try {
      const resultsList = await suwayomiCheckAllUpdates();
      const map: Record<number, SuwayomiSeriesUpdateDto> = {};
      const nextLinks: SuwayomiSeriesLinkDto[] = [];
      let totalNew = 0;
      for (const r of resultsList) {
        map[r.link.seriesId] = r;
        nextLinks.push(r.link);
        if (!r.error) totalNew += r.newChapters.length;
      }
      setUpdateResults(map);
      setLinkedSeries(nextLinks);
      setUpdatesNotice(
        totalNew > 0
          ? `Found ${totalNew} new chapter${totalNew === 1 ? "" : "s"} across ${resultsList.length} linked series.`
          : `All ${resultsList.length} linked series are up to date.`
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingAllUpdates(false);
    }
  };

  const handleCheckOneUpdate = async (seriesId: number) => {
    setCheckingSeriesId(seriesId);
    setErrorMessage(null);
    setUpdatesNotice(null);
    try {
      const res = await suwayomiCheckSeriesUpdates(seriesId);
      setUpdateResults((prev) => ({ ...prev, [seriesId]: res }));
      setLinkedSeries((prev) =>
        prev.map((l) => (l.seriesId === seriesId ? res.link : l))
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingSeriesId(null);
    }
  };

  const handleEnqueueSeriesUpdate = async (dto: SuwayomiSeriesUpdateDto) => {
    if (dto.newChapters.length === 0) return;
    setErrorMessage(null);
    try {
      const snap = await suwayomiEnqueueDownloads({
        mangaId: dto.link.suwayomiMangaId,
        sourceId: dto.link.suwayomiSourceId,
        seriesTitle: dto.link.seriesName,
        author: dto.author,
        description: dto.description,
        targetCategoryFolder: dto.link.categoryFolder,
        chapters: dto.newChapters.map((ch) => ({
          chapterId: ch.id,
          name: ch.name,
          chapterNumber: ch.chapterNumber,
        })),
      });
      if (queueSnapshot === undefined) setLocalQueue(snap);
      setUpdateResults((prev) => ({
        ...prev,
        [dto.link.seriesId]: { ...dto, newChapters: [] },
      }));
      setUpdatesNotice(
        `Queued ${dto.newChapters.length} new chapter${dto.newChapters.length === 1 ? "" : "s"} for ${dto.link.seriesName}.`
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDownloadAllUpdates = async () => {
    const withNew = Object.values(updateResults).filter(
      (r) => !r.error && r.newChapters.length > 0
    );
    if (withNew.length === 0) return;
    setErrorMessage(null);
    let totalQueued = 0;
    try {
      let lastSnap: SuwayomiDownloadQueueSnapshot | null = null;
      for (const dto of withNew) {
        lastSnap = await suwayomiEnqueueDownloads({
          mangaId: dto.link.suwayomiMangaId,
          sourceId: dto.link.suwayomiSourceId,
          seriesTitle: dto.link.seriesName,
          author: dto.author,
          description: dto.description,
          targetCategoryFolder: dto.link.categoryFolder,
          chapters: dto.newChapters.map((ch) => ({
            chapterId: ch.id,
            name: ch.name,
            chapterNumber: ch.chapterNumber,
          })),
        });
        totalQueued += dto.newChapters.length;
      }
      if (lastSnap && queueSnapshot === undefined) setLocalQueue(lastSnap);
      setUpdateResults((prev) => {
        const next = { ...prev };
        for (const dto of withNew) {
          next[dto.link.seriesId] = { ...dto, newChapters: [] };
        }
        return next;
      });
      setUpdatesNotice(
        `Queued ${totalQueued} new chapter${totalQueued === 1 ? "" : "s"} across ${withNew.length} series.`
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const handleUnlinkSeries = async (seriesId: number) => {
    try {
      await suwayomiUnlinkSeries(seriesId);
      setLinkedSeries((prev) => prev.filter((l) => l.seriesId !== seriesId));
      setUpdateResults((prev) => {
        const next = { ...prev };
        delete next[seriesId];
        return next;
      });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const handleInstallBundled = async () => {
    setInstallingBundled(true);
    setErrorMessage(null);
    setRuntimeProgress(null);
    try {
      const st = await suwayomiInstallBundled();
      setRuntimeStatus(st);
      await loadSourcesAndInfo();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setInstallingBundled(false);
    }
  };

  const handleStartBundled = async () => {
    setStartingBundled(true);
    setErrorMessage(null);
    try {
      const st = await suwayomiStartBundled();
      setRuntimeStatus(st);
      await loadSourcesAndInfo();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingBundled(false);
    }
  };

  const handleConnectExternal = async (event: FormEvent) => {
    event.preventDefault();
    const cleanUrl = urlInput.trim().replace(/\/+$/, "");
    const cleanUser = userInput.trim();
    if (!cleanUrl) {
      setErrorMessage("Enter your Suwayomi server URL (for example http://127.0.0.1:4567).");
      return;
    }
    setConnecting(true);
    setErrorMessage(null);
    try {
      const info = await suwayomiTestConnection({
        serverUrl: cleanUrl,
        username: cleanUser,
        password: passInput,
      });
      onUpdateSettings({
        suwayomiMode: "external",
        suwayomiUrl: cleanUrl,
        suwayomiUsername: cleanUser,
        suwayomiPassword: passInput,
      });
      setServerInfo(info);
      const fetchedSources = await suwayomiListSources();
      setSources(fetchedSources);
      setShowConfig(false);
      requestAnimationFrame(() => searchInputRef.current?.focus());
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setConnecting(false);
    }
  };

  const runSearch = useCallback(
    async (
      nextPage: number,
      append: boolean,
      overrideSourceId?: string,
      overrideMode?: "POPULAR" | "LATEST",
      overrideQuery?: string
    ) => {
      const srcId = overrideSourceId ?? selectedSourceId;
      const modeToUse = overrideMode ?? browseMode;
      const trimmed = (overrideQuery ?? query).trim();
      const seq = ++searchSeqRef.current;

      setSearching(true);
      setErrorMessage(null);
      try {
        const res = await suwayomiSearchManga({
          sourceId: srcId,
          query: trimmed,
          page: nextPage,
          mode: modeToUse,
        });
        if (seq !== searchSeqRef.current) return;
        setPage(nextPage);
        setHasNextPage(res.hasNextPage);
        setResults((prev) => {
          if (!append) return res.mangas;
          const seen = new Set(prev.map((m) => `${m.sourceId}:${m.id}`));
          const merged = prev.slice();
          for (const item of res.mangas) {
            const key = `${item.sourceId}:${item.id}`;
            if (!seen.has(key)) {
              seen.add(key);
              merged.push(item);
            }
          }
          return merged;
        });
      } catch (err) {
        if (seq !== searchSeqRef.current) return;
        setErrorMessage(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === searchSeqRef.current) {
          setSearching(false);
        }
      }
    },
    [browseMode, query, selectedSourceId]
  );

  // Auto-populate Browse & Search when sources finish loading.
  useEffect(() => {
    if (
      activeTab === "browse" &&
      serverInfo &&
      !showConfig &&
      sources.length > 0 &&
      !hasAutoLoadedRef.current
    ) {
      hasAutoLoadedRef.current = true;
      void runSearch(1, false, selectedSourceId, browseMode, "");
    }
  }, [activeTab, serverInfo, showConfig, sources, selectedSourceId, browseMode, runSearch]);

  const handleSearchSubmit = (event: FormEvent) => {
    event.preventDefault();
    void runSearch(1, false);
  };

  const handleOpenManga = async (manga: SuwayomiMangaItem) => {
    setSelectedManga(manga);
    setChapters([]);
    setSelectedChapterIds(new Set());
    setQueuedNotice(null);
    setErrorMessage(null);
    setLoadingDetails(true);
    try {
      const details = await suwayomiGetMangaDetails(manga.id);
      setSelectedManga(details.manga);
      setChapters(details.chapters);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDetails(false);
    }
  };

  const handleAddRepo = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = repoInput.trim();
    if (!trimmed) return;
    setRepoBusy(true);
    setErrorMessage(null);
    try {
      const updated = await suwayomiSetExtensionRepos([...repos, trimmed]);
      setRepos(updated);
      setRepoInput("");
      await loadExtensionData(true);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setRepoBusy(false);
    }
  };

  const handleRemoveRepo = async (urlToRemove: string) => {
    setRepoBusy(true);
    setErrorMessage(null);
    try {
      const updated = await suwayomiSetExtensionRepos(
        repos.filter((r) => r !== urlToRemove)
      );
      setRepos(updated);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setRepoBusy(false);
    }
  };

  const handleToggleExtension = async (ext: SuwayomiExtensionDto) => {
    setTogglingPkg(ext.pkgName);
    setErrorMessage(null);
    try {
      const nextInstalled = await suwayomiToggleExtension(ext.pkgName, !ext.isInstalled);
      setExtensions((prev) =>
        prev.map((item) =>
          item.pkgName === ext.pkgName
            ? { ...item, isInstalled: nextInstalled }
            : item
        )
      );
      const updatedSources = await suwayomiListSources();
      setSources(updatedSources);
      setSelectedSourceId((prev) =>
        prev !== "all" && !updatedSources.some((s) => s.id === prev) ? "all" : prev
      );
      hasAutoLoadedRef.current = false;
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setTogglingPkg(null);
    }
  };

  const sortedChapters = useMemo(() => {
    return [...chapters].sort((a, b) =>
      compareChaptersForDisplay(a, b, chapterSortOrder)
    );
  }, [chapters, chapterSortOrder]);

  const handleDownloadSelected = async () => {
    if (!selectedManga || selectedChapterIds.size === 0 || enqueueing) return;
    const toDownload = chapters
      .filter((ch) => selectedChapterIds.has(ch.id))
      .sort((a, b) => compareChaptersForDisplay(a, b, "asc"))
      .map((ch) => ({
        chapterId: ch.id,
        name: ch.name,
        chapterNumber: ch.chapterNumber,
      }));

    setEnqueueing(true);
    setQueuedNotice(null);
    setErrorMessage(null);

    try {
      const snap = await suwayomiEnqueueDownloads({
        mangaId: selectedManga.id,
        sourceId: selectedManga.sourceId,
        seriesTitle: selectedManga.title,
        author: selectedManga.author,
        description: selectedManga.description,
        targetCategoryFolder: targetFolder,
        chapters: toDownload,
      });
      if (queueSnapshot === undefined) {
        setLocalQueue(snap);
      }
      setSelectedChapterIds(new Set());
      setQueuedNotice(
        `Added ${toDownload.length} chapter${toDownload.length === 1 ? "" : "s"} of ${selectedManga.title} to the Downloads queue.`
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setEnqueueing(false);
    }
  };

  const handleCancelQueued = async (queueId: string) => {
    try {
      const snap = await suwayomiCancelQueuedDownload(queueId);
      if (queueSnapshot === undefined) setLocalQueue(snap);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCancelAllQueued = async () => {
    try {
      const snap = await suwayomiCancelAllQueuedDownloads();
      if (queueSnapshot === undefined) setLocalQueue(snap);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const handleClearFinished = async () => {
    try {
      const snap = await suwayomiClearFinishedDownloads();
      if (queueSnapshot === undefined) setLocalQueue(snap);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const activeChapterIdsInQueue = useMemo(() => {
    const map = new Map<number, SuwayomiQueuedDownloadItem>();
    if (!queue) return map;
    for (const item of queue.items) {
      if (["queued", "fetching_pages", "downloading", "packing", "done"].includes(item.status)) {
        map.set(item.chapterId, item);
      }
    }
    return map;
  }, [queue]);

  const sourceNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of sources) {
      map.set(s.id, s.displayName);
    }
    return map;
  }, [sources]);

  const filteredExtensions = useMemo(() => {
    const needle = extFilter.trim().toLowerCase();
    if (!needle) return extensions;
    return extensions.filter(
      (ext) =>
        ext.name.toLowerCase().includes(needle) ||
        ext.lang.toLowerCase().includes(needle) ||
        ext.pkgName.toLowerCase().includes(needle)
    );
  }, [extFilter, extensions]);

  const needsBundledInstall =
    settings.suwayomiMode === "bundled" &&
    runtimeStatus !== null &&
    !runtimeStatus.installed &&
    !showConfig;

  const isBundledReady =
    settings.suwayomiMode === "bundled" &&
    runtimeStatus?.installed &&
    runtimeStatus?.running &&
    Boolean(serverInfo);

  const isConnected =
    !showConfig &&
    (isBundledReady || (settings.suwayomiMode === "external" && Boolean(serverInfo)));

  const installedExtCount = extensions.filter((e) => e.isInstalled).length;

  return (
    <section
      aria-label="Suwayomi"
      style={{
        display: "flex",
        flexDirection: "column",
        borderRadius: 0,
      }}
    >
      {/* Sticky header matching SeriesView */}
      <div className="series-sticky-bar">
        <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
          {selectedManga && activeTab === "browse" && !showConfig ? (
            <button
              type="button"
              className="btn"
              disabled={isBusy}
              onClick={() => {
                setSelectedManga(null);
                setQueuedNotice(null);
                setErrorMessage(null);
              }}
            >
              <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />
              Back to Results
            </button>
          ) : (
            <button
              type="button"
              className="btn"
              disabled={isBusy}
              onClick={onBack}
            >
              <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />
              Back to Library
            </button>
          )}

          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            <Server size={15} strokeWidth={1.75} aria-hidden="true" />
            <span
              style={{
                fontFamily: "var(--font-serif)",
                fontSize: 16,
                fontWeight: 600,
                color: "var(--ink-primary)",
                whiteSpace: "nowrap",
              }}
            >
              Suwayomi
            </span>
            {serverInfo && !showConfig && (
              <span className="desk-meta" style={{ fontSize: 12, whiteSpace: "nowrap" }}>
                {settings.suwayomiMode === "bundled" ? "Built-in" : "External"} · v{serverInfo.version}
              </span>
            )}
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {(isConnected || (queue && queue.items.length > 0)) && (
            <div className="segmented" role="tablist" aria-label="Suwayomi panels">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "browse"}
                className={`btn ${activeTab === "browse" ? "btn-active" : "btn-ghost"}`}
                style={{ height: 30, padding: "0 12px", fontSize: 12, borderRadius: 0 }}
                onClick={() => {
                  setShowConfig(false);
                  setActiveTab("browse");
                }}
              >
                Browse &amp; Download
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "updates"}
                className={`btn ${activeTab === "updates" ? "btn-active" : "btn-ghost"}`}
                style={{ height: 30, padding: "0 12px", fontSize: 12, borderRadius: 0 }}
                onClick={() => {
                  setShowConfig(false);
                  setActiveTab("updates");
                }}
              >
                Updates{totalNewUpdatesCount > 0 ? ` (${totalNewUpdatesCount})` : ""}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "downloads"}
                className={`btn ${activeTab === "downloads" ? "btn-active" : "btn-ghost"}`}
                style={{ height: 30, padding: "0 12px", fontSize: 12, borderRadius: 0 }}
                onClick={() => {
                  setShowConfig(false);
                  setActiveTab("downloads");
                }}
              >
                Downloads
                {queue?.isScanning
                  ? " (Scanning)"
                  : activeOrQueuedCount > 0
                    ? ` (${activeOrQueuedCount})`
                    : queue && queue.items.length > 0
                      ? ` (${queue.items.length})`
                      : ""}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "extensions"}
                className={`btn ${activeTab === "extensions" ? "btn-active" : "btn-ghost"}`}
                style={{ height: 30, padding: "0 12px", fontSize: 12, borderRadius: 0 }}
                onClick={() => {
                  setShowConfig(false);
                  setActiveTab("extensions");
                }}
              >
                Extensions{installedExtCount > 0 ? ` (${installedExtCount})` : ""}
              </button>
            </div>
          )}

          <button
            type="button"
            className={`btn ${showConfig ? "btn-active" : ""}`}
            style={{ height: 30, padding: "0 10px", fontSize: 12 }}
            disabled={isBusy}
            onClick={() => setShowConfig((prev) => !prev)}
          >
            Server
          </button>
        </div>
      </div>

      {/* Main page body matching SeriesView */}
      <div className="series-view-body">
        {errorMessage && (
          <div
            role="alert"
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 8,
              padding: "10px 14px",
              border: "1px solid var(--border-strong)",
              backgroundColor: "var(--bg-active)",
              fontSize: 12,
              color: "var(--ink-primary)",
              whiteSpace: "pre-wrap",
              borderRadius: 0,
            }}
          >
            <AlertTriangle
              size={15}
              strokeWidth={1.75}
              style={{ flexShrink: 0, marginTop: 1 }}
              aria-hidden="true"
            />
            <span>{errorMessage}</span>
          </div>
        )}

        {!showConfig &&
          activeTab !== "downloads" &&
          (activeOrQueuedCount > 0 || queue?.isScanning) && (
            <div
              role="status"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                padding: "9px 14px",
                border: "1px solid var(--border-strong)",
                backgroundColor: "var(--bg-surface)",
                fontSize: 12,
                borderRadius: 0,
              }}
            >
              <div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 4, flex: 1 }}>
                <span style={{ fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {queue?.isScanning
                    ? "Auto-rescanning library after downloads..."
                    : activeQueueItem
                      ? `Downloading ${activeQueueItem.seriesTitle} — ${activeQueueItem.chapterName} (${formatQueueItemStatus(activeQueueItem)})`
                      : `${activeOrQueuedCount} chapter${activeOrQueuedCount === 1 ? "" : "s"} queued`}
                </span>
                {activeQueueItem && !queue?.isScanning && (
                  <div className="progress-track" style={{ height: 4, borderRadius: 0 }}>
                    <div
                      className="progress-fill"
                      style={{
                        width: `${queueItemProgressPct(activeQueueItem)}%`,
                        borderRadius: 0,
                      }}
                    />
                  </div>
                )}
              </div>
              <button
                type="button"
                className="btn"
                style={{ height: 28, padding: "0 10px", fontSize: 11, flexShrink: 0 }}
                onClick={() => setActiveTab("downloads")}
              >
                View Queue
              </button>
            </div>
          )}

        {showConfig ? (
          <div
            style={{
              maxWidth: 720,
              display: "flex",
              flexDirection: "column",
              gap: 14,
              padding: 20,
              border: "1px solid var(--border-subtle)",
              backgroundColor: "var(--bg-surface)",
              borderRadius: 0,
            }}
          >
            <h1
              style={{
                margin: 0,
                fontFamily: "var(--font-serif)",
                fontSize: 20,
                fontWeight: 600,
              }}
            >
              Suwayomi Server Settings
            </h1>

            <div className="segmented" role="group" aria-label="Suwayomi mode" style={{ display: "flex" }}>
              <button
                type="button"
                className={`btn ${settings.suwayomiMode === "bundled" ? "btn-active" : "btn-ghost"}`}
                style={{ flex: 1, height: 34, borderRadius: 0 }}
                onClick={() => {
                  setErrorMessage(null);
                  setShowConfig(false);
                  onUpdateSettings({ suwayomiMode: "bundled" });
                }}
              >
                Built-in Portable
              </button>
              <button
                type="button"
                className={`btn ${settings.suwayomiMode === "external" ? "btn-active" : "btn-ghost"}`}
                style={{ flex: 1, height: 34, borderRadius: 0 }}
                onClick={() => {
                  setErrorMessage(null);
                  onUpdateSettings({ suwayomiMode: "external" });
                }}
              >
                External Server
              </button>
            </div>

            <form
              onSubmit={(e) => void handleConnectExternal(e)}
              style={{ display: "flex", flexDirection: "column", gap: 12 }}
            >
              <div>
                <div className="control-label" style={{ marginBottom: 4 }}>
                  External Suwayomi-Server URL
                </div>
                <input
                  type="url"
                  className="search-input"
                  style={{ paddingLeft: 10 }}
                  placeholder="http://127.0.0.1:4567"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  required
                />
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <div>
                  <div className="control-label" style={{ marginBottom: 4 }}>
                    Username (optional)
                  </div>
                  <input
                    type="text"
                    className="search-input"
                    style={{ paddingLeft: 10 }}
                    placeholder="Optional"
                    value={userInput}
                    onChange={(e) => setUserInput(e.target.value)}
                  />
                </div>
                <div>
                  <div className="control-label" style={{ marginBottom: 4 }}>
                    Password (optional)
                  </div>
                  <input
                    type="password"
                    className="search-input"
                    style={{ paddingLeft: 10 }}
                    placeholder="Optional"
                    value={passInput}
                    onChange={(e) => setPassInput(e.target.value)}
                  />
                </div>
              </div>
              <p className="desk-meta" style={{ margin: 0, fontSize: 12 }}>
                Configure FlareSolverr/Byparr inside Suwayomi settings if needed.
                Connection details are stored in ./data/settings.json.
              </p>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={connecting || !urlInput.trim()}
                >
                  {connecting ? "Connecting..." : "Connect External Server"}
                </button>
                {serverInfo && (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setShowConfig(false)}
                  >
                    Cancel
                  </button>
                )}
              </div>
            </form>
          </div>
        ) : activeTab === "updates" ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: 12,
                padding: "14px 16px",
                border: "1px solid var(--border-subtle)",
                backgroundColor: "var(--bg-surface)",
                borderRadius: 0,
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                <h1
                  style={{
                    margin: 0,
                    fontFamily: "var(--font-serif)",
                    fontSize: 19,
                    fontWeight: 600,
                  }}
                >
                  Series Updates
                </h1>
                <div className="desk-meta" style={{ fontSize: 12 }}>
                  {linkedSeries.length === 0
                    ? "No series are linked to Suwayomi yet."
                    : `${linkedSeries.length} linked series tracked for new chapters.`}
                </div>
                {updatesNotice && (
                  <div className="desk-meta" style={{ fontSize: 12, color: "var(--ink-primary)" }}>
                    {updatesNotice}
                  </div>
                )}
              </div>

              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="btn"
                  disabled={checkingAllUpdates || linkedSeries.length === 0 || !isConnected}
                  onClick={() => void handleCheckAllUpdates()}
                >
                  <RefreshCw size={13} strokeWidth={1.75} aria-hidden="true" />
                  {checkingAllUpdates ? "Checking All..." : "Check All for Updates"}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={totalNewUpdatesCount === 0}
                  onClick={() => void handleDownloadAllUpdates()}
                >
                  <Download size={13} strokeWidth={1.75} aria-hidden="true" />
                  Download All New{totalNewUpdatesCount > 0 ? ` (${totalNewUpdatesCount})` : ""}
                </button>
              </div>
            </div>

            {linkedSeries.length === 0 ? (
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
                Downloading chapters from Suwayomi automatically links the series here.
                For series already in your library, open the series page and click Link to Suwayomi.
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
                {linkedSeries.map((link, idx) => {
                  const res = updateResults[link.seriesId];
                  const newCount = res && !res.error ? res.newChapters.length : 0;
                  const lastCheckedLabel = link.lastCheckedAt
                    ? new Date(link.lastCheckedAt).toLocaleString()
                    : "Never checked";
                  return (
                    <div
                      key={link.seriesId}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                        gap: 12,
                        padding: "12px 14px",
                        borderBottom:
                          idx < linkedSeries.length - 1
                            ? "1px solid var(--border-subtle)"
                            : "none",
                      }}
                    >
                      <div style={{ minWidth: 0, flex: "1 1 260px" }}>
                        <div style={{ fontSize: 13, fontWeight: 600, color: "var(--ink-primary)" }}>
                          {link.seriesName}
                        </div>
                        <div className="desk-meta" style={{ fontSize: 11 }}>
                          Linked to "{link.mangaTitle}" · ./library/{link.categoryFolder}/ ·{" "}
                          {lastCheckedLabel}
                        </div>
                        {res?.error ? (
                          <div className="desk-meta" style={{ fontSize: 11, color: "var(--ink-primary)", marginTop: 3 }}>
                            Error: {res.error}
                          </div>
                        ) : newCount > 0 ? (
                          <div style={{ fontSize: 12, fontWeight: 600, color: "var(--accent)", marginTop: 3 }}>
                            {newCount} new chapter{newCount === 1 ? "" : "s"} available
                          </div>
                        ) : res ? (
                          <div className="desk-meta" style={{ fontSize: 11, marginTop: 3 }}>
                            Up to date ({res.remoteChapterCount} remote chapters)
                          </div>
                        ) : null}
                      </div>

                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                        {newCount > 0 && res && (
                          <button
                            type="button"
                            className="btn btn-primary"
                            style={{ height: 28, fontSize: 12 }}
                            onClick={() => void handleEnqueueSeriesUpdate(res)}
                          >
                            <Download size={12} strokeWidth={1.75} aria-hidden="true" />
                            Download {newCount} New
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn"
                          style={{ height: 28, fontSize: 12 }}
                          disabled={checkingSeriesId === link.seriesId || checkingAllUpdates || !isConnected}
                          onClick={() => void handleCheckOneUpdate(link.seriesId)}
                        >
                          <RefreshCw size={12} strokeWidth={1.75} aria-hidden="true" />
                          {checkingSeriesId === link.seriesId ? "Checking..." : "Check"}
                        </button>
                        <button
                          type="button"
                          className="btn btn-icon btn-ghost"
                          style={{ width: 28, height: 28 }}
                          title="Unlink series"
                          aria-label={`Unlink ${link.seriesName}`}
                          onClick={() => void handleUnlinkSeries(link.seriesId)}
                        >
                          <Trash2 size={13} strokeWidth={1.75} aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : activeTab === "downloads" ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: 12,
                padding: "14px 16px",
                border: "1px solid var(--border-subtle)",
                backgroundColor: "var(--bg-surface)",
                borderRadius: 0,
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                <h1
                  style={{
                    margin: 0,
                    fontFamily: "var(--font-serif)",
                    fontSize: 19,
                    fontWeight: 600,
                  }}
                >
                  Queued Downloads
                </h1>
                <div className="desk-meta" style={{ fontSize: 12 }}>
                  {queue?.isScanning
                    ? "All queued chapters downloaded. Auto-rescanning library..."
                    : queue
                      ? `${queue.activeCount} active / ${queue.queuedCount} queued / ${queue.completedCount} done${queue.failedCount > 0 ? ` / ${queue.failedCount} failed` : ""}`
                      : "Downloads continue in the background even after leaving this page."}
                </div>
                {queue?.lastScan && !queue.isScanning && (
                  <div className="desk-meta" style={{ fontSize: 11 }}>
                    Last auto-rescan indexed {queue.lastScan.added} new item
                    {queue.lastScan.added === 1 ? "" : "s"} ({queue.lastScan.total} total).
                  </div>
                )}
                {queue?.lastError && (
                  <div className="desk-meta" role="alert" style={{ fontSize: 11, color: "var(--ink-primary)" }}>
                    Scan error: {queue.lastError}
                  </div>
                )}
              </div>

              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="btn"
                  style={{ height: 30, fontSize: 12 }}
                  disabled={activeOrQueuedCount === 0}
                  onClick={() => void handleCancelAllQueued()}
                >
                  Cancel All
                </button>
                <button
                  type="button"
                  className="btn"
                  style={{ height: 30, fontSize: 12 }}
                  disabled={
                    !queue ||
                    queue.items.every((i) =>
                      ["queued", "fetching_pages", "downloading", "packing"].includes(i.status)
                    )
                  }
                  onClick={() => void handleClearFinished()}
                >
                  Clear Finished
                </button>
              </div>
            </div>

            {!queue || queue.items.length === 0 ? (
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
                No chapters are queued right now. Queued downloads keep running
                even if you switch back to your library or open a book, and your
                library will auto-rescan once the queue finishes.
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
                {queue.items.map((item, idx) => {
                  const isActive = ["fetching_pages", "downloading", "packing"].includes(item.status);
                  const canCancel = item.status === "queued" || isActive;
                  const pct = queueItemProgressPct(item);
                  return (
                    <div
                      key={item.queueId}
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 6,
                        padding: "11px 14px",
                        borderBottom:
                          idx < queue.items.length - 1
                            ? "1px solid var(--border-subtle)"
                            : "none",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 12,
                        }}
                      >
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div
                            style={{
                              fontSize: 13,
                              fontWeight: 600,
                              color: "var(--ink-primary)",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {item.seriesTitle} — {item.chapterName}
                          </div>
                          <div className="desk-meta" style={{ fontSize: 11 }}>
                            ./library/{item.targetCategoryFolder}/ ·{" "}
                            {formatQueueItemStatus(item)}
                            {item.error && item.status === "error"
                              ? ` · ${item.error}`
                              : ""}
                          </div>
                        </div>

                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                          {item.status === "done" && (
                            <Check size={14} strokeWidth={2} aria-hidden="true" />
                          )}
                          {canCancel && (
                            <button
                              type="button"
                              className="btn btn-icon btn-ghost"
                              style={{ width: 26, height: 26 }}
                              title="Cancel download"
                              aria-label={`Cancel ${item.chapterName}`}
                              onClick={() => void handleCancelQueued(item.queueId)}
                            >
                              <X size={13} strokeWidth={1.75} aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      </div>

                      {isActive && (
                        <div className="progress-track" style={{ height: 5, borderRadius: 0 }}>
                          <div
                            className="progress-fill"
                            style={{ width: `${pct}%`, borderRadius: 0 }}
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : needsBundledInstall || installingBundled ? (
          <div
            style={{
              maxWidth: 720,
              padding: 24,
              border: "1px solid var(--border-subtle)",
              backgroundColor: "var(--bg-surface)",
              display: "flex",
              flexDirection: "column",
              gap: 14,
              borderRadius: 0,
            }}
          >
            <h1
              style={{
                margin: 0,
                fontFamily: "var(--font-serif)",
                fontSize: 22,
                fontWeight: 600,
              }}
            >
              Install Built-in Suwayomi Engine
            </h1>
            <p className="desk-meta" style={{ margin: 0, lineHeight: 1.55 }}>
              Olive Reader can download the official portable Suwayomi-Server
              package (includes Java, ~328 MB) directly into ./data/suwayomi/.
              It starts silently when you open this page and shuts down
              automatically when you close Olive Reader.
            </p>

            {installingBundled && runtimeProgress && (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }} role="status">
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, fontWeight: 600 }}>
                  <span>{runtimeProgress.message}</span>
                  {runtimeProgress.totalBytes > 0 && (
                    <span style={{ fontVariantNumeric: "tabular-nums" }}>
                      {Math.round(runtimeProgress.percent)}%
                    </span>
                  )}
                </div>
                <div className="progress-track" style={{ height: 8, borderRadius: 0 }}>
                  <div
                    className="progress-fill"
                    style={{
                      width: `${Math.min(100, Math.max(0, runtimeProgress.percent))}%`,
                      borderRadius: 0,
                    }}
                  />
                </div>
                {runtimeProgress.totalBytes > 0 && (
                  <div className="desk-meta" style={{ fontSize: 11, fontVariantNumeric: "tabular-nums" }}>
                    {formatFileSize(runtimeProgress.downloadedBytes)} /{" "}
                    {formatFileSize(runtimeProgress.totalBytes)}
                  </div>
                )}
              </div>
            )}

            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn btn-primary"
                disabled={installingBundled}
                onClick={() => void handleInstallBundled()}
              >
                <Download size={14} strokeWidth={1.75} aria-hidden="true" />
                {installingBundled
                  ? "Installing..."
                  : "Install Built-in Suwayomi (~328 MB)"}
              </button>
              <button
                type="button"
                className="btn"
                disabled={installingBundled}
                onClick={() => {
                  onUpdateSettings({ suwayomiMode: "external" });
                  setShowConfig(true);
                }}
              >
                Use External Server Instead
              </button>
            </div>
          </div>
        ) : startingBundled || connecting ? (
          <div
            style={{
              maxWidth: 720,
              padding: 20,
              border: "1px solid var(--border-subtle)",
              backgroundColor: "var(--bg-surface)",
              display: "flex",
              flexDirection: "column",
              gap: 6,
              borderRadius: 0,
            }}
            role="status"
          >
            <div style={{ fontSize: 14, fontWeight: 600 }}>
              {startingBundled
                ? "Starting built-in Suwayomi engine..."
                : "Connecting to Suwayomi..."}
            </div>
            <div className="desk-meta" style={{ fontSize: 12 }}>
              First launch can take a few seconds while Java initializes.
            </div>
          </div>
        ) : !isConnected ? (
          <div
            style={{
              maxWidth: 720,
              padding: 20,
              border: "1px solid var(--border-subtle)",
              backgroundColor: "var(--bg-surface)",
              display: "flex",
              flexDirection: "column",
              gap: 12,
              borderRadius: 0,
            }}
          >
            <div className="desk-meta">
              Built-in Suwayomi engine is currently stopped.
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleStartBundled()}
              >
                Start Engine
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => setShowConfig(true)}
              >
                Server Settings
              </button>
            </div>
          </div>
        ) : activeTab === "extensions" ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div
              style={{
                padding: 18,
                border: "1px solid var(--border-subtle)",
                backgroundColor: "var(--bg-surface)",
                display: "flex",
                flexDirection: "column",
                gap: 10,
                borderRadius: 0,
              }}
            >
              <div className="control-label" style={{ marginBottom: 0 }}>
                Extension Repositories
              </div>
              <form onSubmit={(e) => void handleAddRepo(e)} style={{ display: "flex", gap: 8 }}>
                <input
                  type="url"
                  className="search-input"
                  style={{ paddingLeft: 10, height: 34, flex: 1 }}
                  placeholder="Paste Suwayomi index.min.json repo URL..."
                  value={repoInput}
                  onChange={(e) => setRepoInput(e.target.value)}
                />
                <button
                  type="submit"
                  className="btn btn-primary"
                  style={{ height: 34 }}
                  disabled={repoBusy || !repoInput.trim()}
                >
                  <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
                  Add Repo
                </button>
              </form>
              {repos.length === 0 ? (
                <div className="desk-meta" style={{ fontSize: 12 }}>
                  No extension repositories configured yet. Add any compatible
                  repository URL you use to list and install extensions.
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {repos.map((url) => (
                    <div
                      key={url}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        padding: "7px 10px",
                        border: "1px solid var(--border-subtle)",
                        backgroundColor: "var(--bg-page)",
                        fontSize: 12,
                        borderRadius: 0,
                      }}
                    >
                      <span
                        style={{
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          minWidth: 0,
                        }}
                        title={url}
                      >
                        {url}
                      </span>
                      <button
                        type="button"
                        className="btn btn-icon btn-ghost"
                        style={{ width: 24, height: 24, flexShrink: 0 }}
                        disabled={repoBusy}
                        onClick={() => void handleRemoveRepo(url)}
                        aria-label={`Remove repo ${url}`}
                      >
                        <Trash2 size={12} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div style={{ display: "flex", gap: 8 }}>
              <div className="search-field" style={{ flex: 1 }}>
                <Search
                  size={14}
                  strokeWidth={1.75}
                  className="search-field-icon"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  className="search-input"
                  placeholder="Filter extensions..."
                  value={extFilter}
                  onChange={(e) => setExtFilter(e.target.value)}
                />
              </div>
              <button
                type="button"
                className="btn"
                disabled={loadingExtensions}
                onClick={() => void loadExtensionData(true)}
              >
                <RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />
                {loadingExtensions ? "Refreshing..." : "Refresh"}
              </button>
            </div>

            {loadingExtensions && extensions.length === 0 ? (
              <p className="desk-meta">Loading extensions...</p>
            ) : filteredExtensions.length === 0 ? (
              <p className="desk-meta">
                No extensions found. Add a repository URL above and click Refresh.
              </p>
            ) : (
              <div
                style={{
                  border: "1px solid var(--border-subtle)",
                  backgroundColor: "var(--bg-surface)",
                  borderRadius: 0,
                }}
              >
                {filteredExtensions.map((ext, idx) => (
                  <div
                    key={ext.pkgName}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 12,
                      padding: "10px 14px",
                      borderBottom:
                        idx < filteredExtensions.length - 1
                          ? "1px solid var(--border-subtle)"
                          : "none",
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 13, fontWeight: 500 }}>
                        {ext.name}
                      </div>
                      <div className="desk-meta" style={{ fontSize: 11 }}>
                        {ext.lang.toUpperCase()} · v{ext.versionName || "?"}
                        {ext.isObsolete ? " · Obsolete" : ""}
                      </div>
                    </div>
                    <button
                      type="button"
                      className={`btn ${ext.isInstalled ? "" : "btn-primary"}`}
                      style={{ height: 28, padding: "0 12px", fontSize: 11, flexShrink: 0 }}
                      disabled={togglingPkg === ext.pkgName}
                      onClick={() => void handleToggleExtension(ext)}
                    >
                      {togglingPkg === ext.pkgName
                        ? "..."
                        : ext.isInstalled
                          ? "Uninstall"
                          : "Install"}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : selectedManga ? (
          /* Series Detail & Chapter Download View matching SeriesView */
          <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "180px 1fr",
                gap: 22,
                padding: 20,
                backgroundColor: "var(--bg-surface)",
                border: "1px solid var(--border-subtle)",
                borderRadius: 0,
              }}
            >
              <div
                style={{
                  width: 180,
                  height: 270,
                  border: "1px solid var(--border-subtle)",
                  backgroundColor: "var(--bg-page)",
                  overflow: "hidden",
                  borderRadius: 0,
                }}
              >
                <SuwayomiCover
                  url={selectedManga.thumbnailUrl}
                  alt={`${selectedManga.title} cover`}
                />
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
                  {selectedManga.sourceId && sourceNameById.get(selectedManga.sourceId) && (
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
                      {sourceNameById.get(selectedManga.sourceId)}
                    </div>
                  )}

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
                    {selectedManga.title}
                  </h1>

                  <div className="desk-meta" style={{ fontSize: 12, marginBottom: 10 }}>
                    {[selectedManga.author, selectedManga.status]
                      .filter(Boolean)
                      .join(" / ") || "No metadata"}
                  </div>

                  {selectedManga.description && (
                    <p
                      style={{
                        margin: 0,
                        fontSize: 13,
                        lineHeight: 1.55,
                        color: "var(--ink-secondary)",
                        maxWidth: 760,
                      }}
                    >
                      {selectedManga.description}
                    </p>
                  )}
                </div>

                <div style={{ maxWidth: 420 }}>
                  <label htmlFor="suwayomi-target-folder" className="control-label">
                    <span>Save Chapters Into Library Folder</span>
                  </label>
                  <select
                    id="suwayomi-target-folder"
                    className="select-field"
                    style={{ width: "100%" }}
                    value={targetFolder}
                    onChange={(e) => setTargetFolder(e.target.value)}
                  >
                    {categories.map((cat) => (
                      <option key={cat.id} value={cat.folderName}>
                        ./library/{cat.folderName}/
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </div>

            {queuedNotice && (
              <div
                className="scan-banner"
                role="status"
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  margin: 0,
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
                  <Check size={14} strokeWidth={2} aria-hidden="true" />
                  {queuedNotice}
                </span>
                <button
                  type="button"
                  className="btn"
                  style={{ height: 28, padding: "0 10px", fontSize: 12, flexShrink: 0 }}
                  onClick={() => setActiveTab("downloads")}
                >
                  View Downloads Queue
                </button>
              </div>
            )}

            <div>
              <div className="series-list-header">
                <h2 className="section-heading" style={{ margin: 0 }}>
                  Chapters ({chapters.length})
                </h2>

                <div className="series-bulk-controls">
                  <button
                    type="button"
                    className="btn"
                    style={{ height: 28, padding: "0 10px", fontSize: 12 }}
                    disabled={chapters.length === 0}
                    onClick={() =>
                      setChapterSortOrder((prev) => (prev === "asc" ? "desc" : "asc"))
                    }
                    title="Toggle chapter order"
                  >
                    <ArrowDownUp size={12} strokeWidth={1.75} aria-hidden="true" />
                    {chapterSortOrder === "asc" ? "Ch. 1 First" : "Latest First"}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    style={{ height: 28, padding: "0 10px", fontSize: 12 }}
                    disabled={chapters.length === 0}
                    onClick={() => setSelectedChapterIds(new Set(chapters.map((c) => c.id)))}
                  >
                    Select All
                  </button>
                  <button
                    type="button"
                    className="btn"
                    style={{ height: 28, padding: "0 10px", fontSize: 12 }}
                    disabled={chapters.length === 0}
                    onClick={() =>
                      setSelectedChapterIds(
                        new Set(chapters.filter((c) => !c.isRead).map((c) => c.id))
                      )
                    }
                  >
                    Unread Only
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ height: 28, padding: "0 10px", fontSize: 12 }}
                    disabled={selectedChapterIds.size === 0}
                    onClick={() => setSelectedChapterIds(new Set())}
                  >
                    Clear
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ height: 28, padding: "0 12px", fontSize: 12 }}
                    disabled={enqueueing || selectedChapterIds.size === 0}
                    onClick={() => void handleDownloadSelected()}
                  >
                    <Download size={13} strokeWidth={1.75} aria-hidden="true" />
                    {enqueueing
                      ? "Queueing..."
                      : `Queue Selected (${selectedChapterIds.size})`}
                  </button>
                </div>
              </div>

              {loadingDetails ? (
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
                  Loading chapters from Suwayomi...
                </div>
              ) : chapters.length === 0 ? (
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
                  No chapters were returned for this series.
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
                  {sortedChapters.map((ch, idx) => {
                    const checked = selectedChapterIds.has(ch.id);
                    const queuedItem = activeChapterIdsInQueue.get(ch.id);
                    return (
                      <label
                        key={ch.id}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 12,
                          padding: "10px 14px",
                          borderBottom:
                            idx < sortedChapters.length - 1
                              ? "1px solid var(--border-subtle)"
                              : "none",
                          cursor: "pointer",
                          fontSize: 13,
                          color: "var(--ink-primary)",
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setSelectedChapterIds((prev) => {
                              const next = new Set(prev);
                              if (next.has(ch.id)) next.delete(ch.id);
                              else next.add(ch.id);
                              return next;
                            })
                          }
                          style={{ accentColor: "var(--accent)", borderRadius: 0 }}
                        />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div
                            style={{
                              fontWeight: 500,
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {formatChapterLabel(ch)}
                          </div>
                          {(ch.scanlator || ch.isRead || queuedItem) && (
                            <div className="desk-meta" style={{ fontSize: 11 }}>
                              {[
                                ch.scanlator,
                                ch.isRead ? "Read on server" : null,
                                queuedItem ? formatQueueItemStatus(queuedItem) : null,
                              ]
                                .filter(Boolean)
                                .join(" / ")}
                            </div>
                          )}
                        </div>
                        {Number.isFinite(ch.chapterNumber) && ch.chapterNumber >= 0 && (
                          <span className="desk-meta" style={{ fontSize: 12, fontVariantNumeric: "tabular-nums" }}>
                            #{ch.chapterNumber}
                          </span>
                        )}
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        ) : (
          /* Browse & Search View */
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <form
              onSubmit={handleSearchSubmit}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                flexWrap: "wrap",
                padding: 14,
                border: "1px solid var(--border-subtle)",
                backgroundColor: "var(--bg-surface)",
                borderRadius: 0,
              }}
            >
              <select
                className="select-field"
                style={{ width: 230, height: 34 }}
                aria-label="Suwayomi source"
                value={selectedSourceId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  let nextMode = browseMode;
                  if (nextMode === "LATEST") {
                    const nextSupportsLatest =
                      nextId === "all"
                        ? (hasOnlineSources
                            ? sources.filter((s) => !isLocalSuwayomiSource(s))
                            : sources
                          ).some((s) => s.supportsLatest)
                        : (sources.find((s) => s.id === nextId)?.supportsLatest ?? true);
                    if (!nextSupportsLatest) {
                      nextMode = "POPULAR";
                      setBrowseMode("POPULAR");
                    }
                  }
                  setSelectedSourceId(nextId);
                  setErrorMessage(null);
                  void runSearch(1, false, nextId, nextMode, query);
                }}
              >
                <option value="all">All Sources</option>
                {sources.map((src) => (
                  <option key={src.id} value={src.id}>
                    {src.displayName} ({src.lang})
                  </option>
                ))}
              </select>

              {(() => {
                const isBrowseFeedActive = !query.trim();
                return (
                  <div
                    className="segmented"
                    role="group"
                    aria-label="Browse mode"
                  >
                    <button
                      type="button"
                      className={`btn ${
                        isBrowseFeedActive && browseMode === "POPULAR"
                          ? "btn-active"
                          : "btn-ghost"
                      }`}
                      style={{ height: 34, padding: "0 12px", fontSize: 12, borderRadius: 0 }}
                      title="Browse Popular"
                      onClick={() => {
                        setBrowseMode("POPULAR");
                        setQuery("");
                        void runSearch(1, false, selectedSourceId, "POPULAR", "");
                      }}
                    >
                      Popular
                    </button>
                    <button
                      type="button"
                      className={`btn ${
                        isBrowseFeedActive && browseMode === "LATEST"
                          ? "btn-active"
                          : "btn-ghost"
                      }`}
                      style={{
                        height: 34,
                        padding: "0 12px",
                        fontSize: 12,
                        borderRadius: 0,
                        ...(!latestSupported ? { opacity: 0.5 } : undefined),
                      }}
                      disabled={!latestSupported}
                      title={
                        !latestSupported
                          ? "Selected source does not support Latest"
                          : "Browse Latest"
                      }
                      onClick={() => {
                        setBrowseMode("LATEST");
                        setQuery("");
                        void runSearch(1, false, selectedSourceId, "LATEST", "");
                      }}
                    >
                      Latest
                    </button>
                  </div>
                );
              })()}

              <div className="search-field" style={{ flex: "1 1 240px" }}>
                <Search
                  size={14}
                  strokeWidth={1.75}
                  className="search-field-icon"
                  aria-hidden="true"
                />
                <input
                  ref={searchInputRef}
                  type="search"
                  className="search-input"
                  placeholder="Search manga title..."
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>

              <button
                type="submit"
                className="btn btn-primary"
                style={{ height: 34 }}
                disabled={searching || connecting}
              >
                {searching ? "Searching..." : "Search"}
              </button>
            </form>

            {sources.length === 0 ? (
              <div
                style={{
                  padding: 20,
                  border: "1px solid var(--border-subtle)",
                  backgroundColor: "var(--bg-surface)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                  borderRadius: 0,
                }}
              >
                <div className="desk-meta" style={{ margin: 0 }}>
                  No sources are installed yet. Open the Extensions tab to add a
                  repository URL and install sources.
                </div>
                <div>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => setActiveTab("extensions")}
                  >
                    Open Extensions
                  </button>
                </div>
              </div>
            ) : searching && results.length === 0 ? (
              <p className="desk-meta">
                Loading manga from{" "}
                {selectedSourceId === "all"
                  ? "all sources"
                  : (sourceNameById.get(selectedSourceId) ?? "source")}
                ...
              </p>
            ) : results.length === 0 && !searching ? (
              <p className="desk-meta">
                {query.trim()
                  ? `No manga matched "${query.trim()}".`
                  : !hasOnlineSources
                    ? "No manga found in Local source. Open the Extensions tab to install manga sources."
                    : "No manga found for this feed. Try searching by title above or switching Popular / Latest."}
              </p>
            ) : (
              <>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fill, minmax(154px, 1fr))",
                    gap: 14,
                  }}
                >
                  {results.map((item) => (
                    <button
                      key={`${item.sourceId}-${item.id}`}
                      type="button"
                      onClick={() => void handleOpenManga(item)}
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        padding: 0,
                        border: "1px solid var(--border-subtle)",
                        backgroundColor: "var(--bg-surface)",
                        color: "var(--ink-primary)",
                        textAlign: "left",
                        cursor: "pointer",
                        borderRadius: 0,
                      }}
                    >
                      <div
                        style={{
                          width: "100%",
                          aspectRatio: "2 / 3",
                          overflow: "hidden",
                          borderBottom: "1px solid var(--border-subtle)",
                          borderRadius: 0,
                        }}
                      >
                        <SuwayomiCover url={item.thumbnailUrl} alt={item.title} />
                      </div>
                      <div style={{ padding: "9px 10px 10px", minWidth: 0 }}>
                        <div
                          style={{
                            fontSize: 13,
                            fontWeight: 600,
                            lineHeight: 1.3,
                            display: "-webkit-box",
                            WebkitLineClamp: 2,
                            WebkitBoxOrient: "vertical",
                            overflow: "hidden",
                          }}
                          title={item.title}
                        >
                          {item.title}
                        </div>
                        {sourceNameById.get(item.sourceId) && (
                          <div
                            className="desk-meta"
                            style={{
                              marginTop: 4,
                              fontSize: 11,
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {sourceNameById.get(item.sourceId)}
                          </div>
                        )}
                      </div>
                    </button>
                  ))}
                </div>

                {hasNextPage && (
                  <div style={{ display: "flex", justifyContent: "center", paddingTop: 4 }}>
                    <button
                      type="button"
                      className="btn"
                      disabled={searching}
                      onClick={() => void runSearch(page + 1, true)}
                    >
                      {searching ? "Loading..." : "Load More"}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
