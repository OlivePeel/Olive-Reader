import { useEffect, useState, type FormEvent } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  Bookmark,
  Check,
  ChevronRight,
  Copy,
  FileText,
  FolderOpen,
  FolderPlus,
  Pencil,
  Plus,
  Server,
  Trash2,
  X,
} from "lucide-react";
import { CategoryIcon } from "../lib/categoryIcons";
import {
  addLibrarySource,
  anilistBeginOAuthLogin,
  anilistConnect,
  anilistDisconnect,
  anilistGetStatus,
  anilistSetGlobalAutoSync,
  createCustomCategory,
  formatFileSize,
  isTauriRuntime,
  pickFolderDialog,
  removeLibrarySource,
  suwayomiInstallBundled,
  suwayomiRuntimeStatus,
  suwayomiStartBundled,
  suwayomiStopBundled,
  suwayomiTestConnection,
  suwayomiUninstallBundled,
  toggleLibrarySource,
} from "../lib/ipc";
import { ShortcutEditor } from "./ShortcutEditor";
import {
  LIBRARY_CARD_SIZE_OPTIONS,
  THEME_OPTIONS,
  type AniListAccountStatusDto,
  type AppSettings,
  type CategorySummary,
  type LibraryCardSize,
  type LibrarySourceDto,
  type LibrarySourceMode,
  type PortableFolderTarget,
  type PortablePathsDto,
  type ShelfSummary,
  type SuwayomiMode,
  type SuwayomiRuntimeProgressEvent,
  type SuwayomiRuntimeStatus,
  type ThemeId,
} from "../types/olive";

const CREATE_NEW_FOLDER_SENTINEL = "__olive_create_new_folder__";

interface SettingsDrawerProps {
  paths: PortablePathsDto | null;
  settings: AppSettings;
  categories: CategorySummary[];
  shelves: ShelfSummary[];
  librarySources: LibrarySourceDto[];
  onClose: () => void;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onOpenFolder: (target: PortableFolderTarget) => void;
  onSourcesChanged: (addedBookIds?: number[]) => void;
  onCreateCategory: () => void;
  onEditCategory: (category: CategorySummary) => void;
  onRequestDeleteCategory: (category: CategorySummary) => void;
  onCategoryCreated: () => void;
  onCreateShelf: (name: string) => Promise<void>;
  onManageShelfBooks: (shelf: ShelfSummary) => void;
  onRequestDeleteShelf: (shelf: ShelfSummary) => void;
}

interface FolderCardEntry {
  label: string;
  description: string;
  target: PortableFolderTarget;
}

const EVERYDAY_FOLDERS: ReadonlyArray<FolderCardEntry> = [
  {
    label: "My Books & Manga",
    description: "Drop book or manga files here to add them to your library.",
    target: "library",
  },
  {
    label: "Extra Fonts",
    description: "Add font files here to use custom fonts while reading.",
    target: "fonts",
  },
  {
    label: "Entire App Folder (Backup)",
    description:
      "Copy this folder to back up or move your whole library and reading progress.",
    target: "root",
  },
];

const ADVANCED_FOLDERS: ReadonlyArray<FolderCardEntry> = [
  {
    label: "Exported Bookmarks",
    description: "Bookmarks you have exported.",
    target: "exports",
  },
  {
    label: "App Data",
    description: "Your saved reading progress, library index, and settings.",
    target: "data",
  },
  {
    label: "Diagnostic Logs",
    description: "Activity logs that help troubleshoot issues.",
    target: "logs",
  },
];

export function SettingsDrawer({
  paths,
  settings,
  categories,
  shelves,
  librarySources,
  onClose,
  onUpdateSettings,
  onOpenFolder,
  onSourcesChanged,
  onCreateCategory,
  onEditCategory,
  onRequestDeleteCategory,
  onCategoryCreated,
  onCreateShelf,
  onManageShelfBooks,
  onRequestDeleteShelf,
}: SettingsDrawerProps) {
  const [sourcePath, setSourcePath] = useState("");
  const [sourceMode, setSourceMode] = useState<LibrarySourceMode>("category");
  const [sourceCategorySlug, setSourceCategorySlug] = useState(
    categories[0]?.slug ?? "books"
  );
  const [sourceCustomCategoryName, setSourceCustomCategoryName] = useState("");
  const [sourceBusy, setSourceBusy] = useState(false);
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [sourceNotice, setSourceNotice] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);
  const [newShelfName, setNewShelfName] = useState("");
  const [creatingShelf, setCreatingShelf] = useState(false);
  const [shelfError, setShelfError] = useState<string | null>(null);

  const [suwayomiUrlInput, setSuwayomiUrlInput] = useState(settings.suwayomiUrl);
  const [suwayomiUserInput, setSuwayomiUserInput] = useState(settings.suwayomiUsername);
  const [suwayomiPassInput, setSuwayomiPassInput] = useState(settings.suwayomiPassword);
  const [suwayomiBusy, setSuwayomiBusy] = useState(false);
  const [suwayomiStatus, setSuwayomiStatus] = useState<string | null>(null);
  const [suwayomiError, setSuwayomiError] = useState<string | null>(null);
  const [runtimeStatus, setRuntimeStatus] = useState<SuwayomiRuntimeStatus | null>(null);
  const [runtimeProgress, setRuntimeProgress] =
    useState<SuwayomiRuntimeProgressEvent | null>(null);

  const [anilistStatus, setAniListStatus] = useState<AniListAccountStatusDto | null>(null);
  const [anilistTokenInput, setAniListTokenInput] = useState("");
  const [anilistBusy, setAniListBusy] = useState(false);
  const [anilistNotice, setAniListNotice] = useState<string | null>(null);
  const [anilistError, setAniListError] = useState<string | null>(null);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    anilistGetStatus()
      .then((st) => {
        if (!cancelled) {
          setAniListStatus(st);
        }
      })
      .catch(() => {});

    let unlisten: (() => void) | null = null;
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
        else unlisten = stop;
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, []);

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

  const handleAniListConnect = async () => {
    const token = anilistTokenInput.trim();
    if (!token) {
      setAniListError("Paste your AniList access token first.");
      return;
    }
    setAniListBusy(true);
    setAniListError(null);
    setAniListNotice(null);
    try {
      const st = await anilistConnect({
        accessToken: token,
      });
      setAniListStatus(st);
      setAniListTokenInput("");
      setAniListNotice(`Connected as ${st.viewerName ?? "AniList user"}.`);
    } catch (err) {
      setAniListError(err instanceof Error ? err.message : String(err));
    } finally {
      setAniListBusy(false);
    }
  };

  const handleAniListDisconnect = async () => {
    setAniListBusy(true);
    setAniListError(null);
    setAniListNotice(null);
    try {
      const st = await anilistDisconnect();
      setAniListStatus(st);
      setAniListNotice("Disconnected from AniList.");
    } catch (err) {
      setAniListError(err instanceof Error ? err.message : String(err));
    } finally {
      setAniListBusy(false);
    }
  };

  const handleAniListToggleGlobalAutoSync = async () => {
    if (!anilistStatus) return;
    setAniListBusy(true);
    setAniListError(null);
    try {
      const st = await anilistSetGlobalAutoSync(!anilistStatus.autoSyncEnabled);
      setAniListStatus(st);
    } catch (err) {
      setAniListError(err instanceof Error ? err.message : String(err));
    } finally {
      setAniListBusy(false);
    }
  };

  useEffect(() => {
    setSuwayomiUrlInput(settings.suwayomiUrl);
    setSuwayomiUserInput(settings.suwayomiUsername);
    setSuwayomiPassInput(settings.suwayomiPassword);
  }, [settings.suwayomiUrl, settings.suwayomiUsername, settings.suwayomiPassword]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    suwayomiRuntimeStatus()
      .then((st) => {
        if (!cancelled) setRuntimeStatus(st);
      })
      .catch(() => {});

    let unlisten: (() => void) | null = null;
    listen<SuwayomiRuntimeProgressEvent>("suwayomi-runtime-progress", (event) => {
      if (!cancelled) setRuntimeProgress(event.payload);
    })
      .then((stop) => {
        if (cancelled) stop();
        else unlisten = stop;
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, []);

  const handleInstallBundled = async () => {
    setSuwayomiBusy(true);
    setSuwayomiError(null);
    setSuwayomiStatus(null);
    setRuntimeProgress(null);
    try {
      const st = await suwayomiInstallBundled();
      setRuntimeStatus(st);
      setSuwayomiStatus(
        st.version
          ? `Built-in Suwayomi ${st.version} installed and running.`
          : "Built-in Suwayomi installed and running."
      );
    } catch (err) {
      setSuwayomiError(err instanceof Error ? err.message : String(err));
    } finally {
      setSuwayomiBusy(false);
    }
  };

  const handleStartBundled = async () => {
    setSuwayomiBusy(true);
    setSuwayomiError(null);
    setSuwayomiStatus(null);
    try {
      const st = await suwayomiStartBundled();
      setRuntimeStatus(st);
      setSuwayomiStatus(`Running locally at ${st.url ?? "127.0.0.1"}.`);
    } catch (err) {
      setSuwayomiError(err instanceof Error ? err.message : String(err));
    } finally {
      setSuwayomiBusy(false);
    }
  };

  const handleStopBundled = async () => {
    setSuwayomiBusy(true);
    setSuwayomiError(null);
    setSuwayomiStatus(null);
    try {
      const st = await suwayomiStopBundled();
      setRuntimeStatus(st);
      setSuwayomiStatus("Built-in engine stopped.");
    } catch (err) {
      setSuwayomiError(err instanceof Error ? err.message : String(err));
    } finally {
      setSuwayomiBusy(false);
    }
  };

  const handleRemoveBundled = async () => {
    setSuwayomiBusy(true);
    setSuwayomiError(null);
    setSuwayomiStatus(null);
    setRuntimeProgress(null);
    try {
      const st = await suwayomiUninstallBundled();
      setRuntimeStatus(st);
      setSuwayomiStatus("Removed built-in engine from ./data/suwayomi/.");
    } catch (err) {
      setSuwayomiError(err instanceof Error ? err.message : String(err));
    } finally {
      setSuwayomiBusy(false);
    }
  };

  const handleTestSuwayomi = async () => {
    const cleanUrl = suwayomiUrlInput.trim().replace(/\/+$/, "");
    const cleanUser = suwayomiUserInput.trim();
    setSuwayomiBusy(true);
    setSuwayomiError(null);
    setSuwayomiStatus(null);
    try {
      const info = await suwayomiTestConnection({
        serverUrl: cleanUrl,
        username: cleanUser,
        password: suwayomiPassInput,
      });
      onUpdateSettings({
        suwayomiUrl: cleanUrl,
        suwayomiUsername: cleanUser,
        suwayomiPassword: suwayomiPassInput,
      });
      setSuwayomiStatus(`Connected to ${info.name} v${info.version}`);
    } catch (err) {
      setSuwayomiError(err instanceof Error ? err.message : String(err));
    } finally {
      setSuwayomiBusy(false);
    }
  };

  const handleClearSuwayomi = () => {
    setSuwayomiUrlInput("");
    setSuwayomiUserInput("");
    setSuwayomiPassInput("");
    setSuwayomiStatus(null);
    setSuwayomiError(null);
    onUpdateSettings({
      suwayomiUrl: "",
      suwayomiUsername: "",
      suwayomiPassword: "",
    });
  };

  useEffect(() => {
    if (sourceCategorySlug === CREATE_NEW_FOLDER_SENTINEL) return;
    if (categories.length > 0 && !categories.some((c) => c.slug === sourceCategorySlug)) {
      setSourceCategorySlug(categories[0].slug);
    }
  }, [categories, sourceCategorySlug]);

  const handleAddShelfSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const clean = newShelfName.trim();
    if (!clean || creatingShelf) return;
    setCreatingShelf(true);
    setShelfError(null);
    try {
      await onCreateShelf(clean);
      setNewShelfName("");
    } catch (err) {
      setShelfError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingShelf(false);
    }
  };

  const handleCopyRootPath = async () => {
    if (!paths?.root) return;
    try {
      await navigator.clipboard.writeText(paths.root);
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1800);
    } catch {
      setCopiedPath(false);
    }
  };

  const handleBrowseFolder = async () => {
    setSourceError(null);
    try {
      const picked = await pickFolderDialog();
      if (picked) {
        setSourcePath(picked);
      }
    } catch (err) {
      setSourceError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAddSource = async () => {
    const trimmed = sourcePath.trim().replace(/^["']+|["']+$/g, "").trim();
    if (!trimmed) {
      setSourceError("Choose or enter an existing folder path first.");
      return;
    }
    setSourceBusy(true);
    setSourceError(null);
    setSourceNotice(null);
    try {
      let effectiveSlug: string | null =
        sourceMode !== "root" ? sourceCategorySlug : null;

      if (
        sourceMode !== "root" &&
        sourceCategorySlug === CREATE_NEW_FOLDER_SENTINEL
      ) {
        const cleanName = sourceCustomCategoryName.trim();
        if (!cleanName) {
          setSourceError("Please enter a name for the new library folder.");
          setSourceBusy(false);
          return;
        }
        const createdCat = await createCustomCategory(cleanName, null);
        effectiveSlug = createdCat.slug;
        setSourceCategorySlug(createdCat.slug);
        onCategoryCreated();
      }

      const created = await addLibrarySource({
        path: trimmed,
        mode: sourceMode,
        categorySlug: effectiveSlug,
      });
      setSourcePath("");
      setSourceCustomCategoryName("");
      if (effectiveSlug) {
        setSourceCategorySlug(effectiveSlug);
      }
      setSourceNotice(
        `Added "${created.label}" (${created.bookCount} items found). Your original files were not moved.`
      );
      onSourcesChanged(created.addedBookIds);
    } catch (err) {
      setSourceError(err instanceof Error ? err.message : String(err));
    } finally {
      setSourceBusy(false);
    }
  };

  const handleToggleSource = async (source: LibrarySourceDto) => {
    setSourceBusy(true);
    setSourceError(null);
    setSourceNotice(null);
    try {
      const updated = await toggleLibrarySource(source.id, !source.enabled);
      onSourcesChanged(!source.enabled ? updated.addedBookIds : undefined);
    } catch (err) {
      setSourceError(err instanceof Error ? err.message : String(err));
    } finally {
      setSourceBusy(false);
    }
  };

  const handleRemoveSource = async (source: LibrarySourceDto) => {
    setSourceBusy(true);
    setSourceError(null);
    setSourceNotice(null);
    try {
      await removeLibrarySource(source.id);
      setSourceNotice(
        `Removed "${source.label}" from Olive Reader. Your files are still safe on your PC.`
      );
      onSourcesChanged();
    } catch (err) {
      setSourceError(err instanceof Error ? err.message : String(err));
    } finally {
      setSourceBusy(false);
    }
  };

  return (
    <>
      <div
        className="settings-backdrop"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        className="settings-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
      >
        <header className="drawer-header">
          <h2 className="drawer-title">Settings</h2>
          <button
            type="button"
            className="btn btn-icon btn-ghost"
            onClick={onClose}
            aria-label="Close settings"
          >
            <X size={16} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </header>

        <div className="drawer-body olive-scroll">
          <div className="control-group">
            <div className="control-label">Color Theme</div>
            <div className="theme-grid">
              {THEME_OPTIONS.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className={`theme-tile ${settings.theme === t.id ? "is-active" : ""}`}
                  onClick={() => onUpdateSettings({ theme: t.id as ThemeId })}
                >
                  <div className="theme-swatch-row" aria-hidden="true">
                    <span style={{ backgroundColor: t.swatchPaper }} />
                    <span style={{ backgroundColor: t.swatchInk }} />
                    <span style={{ backgroundColor: t.swatchAccent }} />
                  </div>
                  <span style={{ fontSize: 12, fontWeight: 600 }}>{t.name}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="control-group">
            <div className="control-label">Library Size</div>
            <p className="desk-meta" style={{ marginTop: 0, marginBottom: 10 }}>
              Adjust the size of book covers, series cards, and library rows.
            </p>
            <div
              className="segmented"
              role="group"
              aria-label="Library card size"
              style={{ display: "flex", width: "100%" }}
            >
              {LIBRARY_CARD_SIZE_OPTIONS.map((opt) => {
                const isActive = settings.libraryCardSize === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className={`btn ${isActive ? "btn-active" : "btn-ghost"}`}
                    style={{ flex: 1, height: 34, borderRadius: 0 }}
                    aria-pressed={isActive}
                    onClick={() =>
                      onUpdateSettings({ libraryCardSize: opt.id as LibraryCardSize })
                    }
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="control-group">
            <div className="control-label">Book Folders on This PC</div>
            <p className="desk-meta" style={{ marginTop: 0, marginBottom: 10 }}>
              Read books from folders you already have without copying or moving
              them. Your original files stay right where they are.
            </p>

            <div className="storage-row" style={{ marginBottom: 12 }}>
              <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
                <input
                  type="text"
                  className="search-input"
                  style={{ paddingLeft: 10, height: 32, flex: 1 }}
                  placeholder="Choose a folder on your PC..."
                  aria-label="Folder path to add"
                  value={sourcePath}
                  onChange={(e) => setSourcePath(e.target.value)}
                />
                <button
                  type="button"
                  className="btn"
                  style={{ height: 32 }}
                  onClick={() => void handleBrowseFolder()}
                  disabled={sourceBusy}
                >
                  <FolderOpen size={13} strokeWidth={1.75} aria-hidden="true" />
                  Browse
                </button>
              </div>

              <div style={{ display: "flex", gap: 6, marginBottom: 8, flexWrap: "wrap" }}>
                <select
                  className="select-field"
                  style={{ height: 32, flex: 1, minWidth: 150 }}
                  aria-label="Folder organization"
                  value={sourceMode}
                  onChange={(e) => setSourceMode(e.target.value as LibrarySourceMode)}
                >
                  <option value="category">Put all books in one library folder</option>
                  <option value="root">Keep existing subfolders (Books, Manga, etc.)</option>
                </select>

                {sourceMode === "category" && (
                  <select
                    className="select-field"
                    style={{ height: 32, flex: 1, minWidth: 120 }}
                    aria-label="Target library folder"
                    value={sourceCategorySlug}
                    onChange={(e) => setSourceCategorySlug(e.target.value)}
                  >
                    {categories.map((cat) => (
                      <option key={cat.id} value={cat.slug}>
                        {cat.name}
                      </option>
                    ))}
                    <option value={CREATE_NEW_FOLDER_SENTINEL}>
                      + Create New Library Folder...
                    </option>
                  </select>
                )}
              </div>

              {sourceMode === "category" &&
                sourceCategorySlug === CREATE_NEW_FOLDER_SENTINEL && (
                  <input
                    type="text"
                    className="search-input"
                    style={{ paddingLeft: 10, height: 32, marginBottom: 8 }}
                    placeholder="New library folder name (e.g. Magazines)"
                    aria-label="New library folder name"
                    value={sourceCustomCategoryName}
                    onChange={(e) => setSourceCustomCategoryName(e.target.value)}
                    disabled={sourceBusy}
                  />
                )}

              <button
                type="button"
                className="btn btn-primary"
                style={{ width: "100%", height: 32 }}
                onClick={() => void handleAddSource()}
                disabled={sourceBusy}
              >
                <FolderPlus size={14} strokeWidth={1.75} aria-hidden="true" />
                {sourceBusy ? "Scanning..." : "Add Folder"}
              </button>
            </div>

            {sourceError && (
              <div
                className="rail-muted-note"
                role="alert"
                style={{ margin: "0 0 10px", borderColor: "var(--ink-primary)", color: "var(--ink-primary)" }}
              >
                {sourceError}
              </div>
            )}

            {sourceNotice && (
              <div
                className="scan-banner"
                role="status"
                style={{ margin: "0 0 10px" }}
              >
                <span>{sourceNotice}</span>
              </div>
            )}

            {librarySources.length === 0 ? (
              <p className="desk-meta" style={{ margin: "4px 0 0" }}>
                No extra folders added yet. Olive Reader is using its built-in
                library folder.
              </p>
            ) : (
              librarySources.map((src) => (
                <div key={src.id} className="storage-row">
                  <div className="storage-row-head">
                    <span
                      className="storage-row-label"
                      style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
                    >
                      {src.mode === "file" ? (
                        <FileText size={13} strokeWidth={1.75} aria-hidden="true" />
                      ) : (
                        <FolderOpen size={13} strokeWidth={1.75} aria-hidden="true" />
                      )}
                      {src.label} ({src.bookCount})
                    </span>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className={`btn ${src.enabled ? "btn-active" : ""}`}
                        style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                        disabled={sourceBusy}
                        onClick={() => void handleToggleSource(src)}
                      >
                        {src.enabled ? "Enabled" : "Paused"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-icon"
                        style={{ height: 24, width: 24 }}
                        title={
                          src.mode === "file"
                            ? "Unlink file (keeps file on disk)"
                            : "Unlink folder (keeps files on disk)"
                        }
                        aria-label={`Unlink ${src.label}`}
                        disabled={sourceBusy}
                        onClick={() => void handleRemoveSource(src)}
                      >
                        <Trash2 size={12} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                  <div className="desk-meta" style={{ marginBottom: 3 }}>
                    {src.mode === "root"
                      ? "Matches subfolders automatically"
                      : src.mode === "file"
                        ? `Linked file · Library Folder: ${src.categoryName ?? src.categoryFolder ?? "Custom"}`
                        : `Library Folder: ${src.categoryName ?? src.categoryFolder ?? "Custom"}`}
                  </div>
                  <div className="storage-row-path">{src.rootPath}</div>
                </div>
              ))
            )}
          </div>

          <div className="control-group">
            <div className="control-label">
              <span>Library Folders</span>
              <button
                type="button"
                className="btn"
                style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                onClick={onCreateCategory}
              >
                <Plus size={12} strokeWidth={2} aria-hidden="true" />
                New Folder
              </button>
            </div>
            <p className="desk-meta" style={{ marginTop: 0, marginBottom: 10 }}>
              Rename or change the icon of any library folder. Default folders
              are protected; removing a custom folder moves its books safely to
              Books.
            </p>
            {categories.map((cat) => (
              <div key={cat.id} className="storage-row" style={{ padding: "8px 10px" }}>
                <div className="storage-row-head" style={{ marginBottom: 0 }}>
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 8,
                      minWidth: 0,
                    }}
                  >
                    <CategoryIcon icon={cat.icon} kind={cat.kind} size={14} />
                    <span className="storage-row-label">{cat.name}</span>
                    <span className="desk-meta">({cat.bookCount})</span>
                    {cat.isDefault && (
                      <span
                        style={{
                          padding: "1px 5px",
                          border: "1px solid var(--border-subtle)",
                          backgroundColor: "var(--bg-surface)",
                          fontSize: 10,
                          color: "var(--ink-secondary)",
                          textTransform: "uppercase",
                          letterSpacing: "0.04em",
                        }}
                      >
                        Default
                      </span>
                    )}
                  </span>
                  <div style={{ display: "inline-flex", gap: 6, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="btn"
                      style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                      onClick={() => onEditCategory(cat)}
                    >
                      <Pencil size={11} strokeWidth={1.75} aria-hidden="true" />
                      Edit
                    </button>
                    {!cat.isDefault && (
                      <button
                        type="button"
                        className="btn btn-icon"
                        style={{ height: 24, width: 24 }}
                        title={`Delete "${cat.name}"`}
                        aria-label={`Delete library folder ${cat.name}`}
                        onClick={() => onRequestDeleteCategory(cat)}
                      >
                        <Trash2 size={12} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>

          <div className="control-group">
            <div className="control-label">
              <span>Custom Shelves</span>
              <span>{shelves.length}</span>
            </div>
            <p className="desk-meta" style={{ marginTop: 0, marginBottom: 10 }}>
              Group books from any folder into personal collections without
              moving the files.
            </p>

            <form
              onSubmit={(e) => void handleAddShelfSubmit(e)}
              style={{ display: "flex", gap: 6, marginBottom: shelfError ? 6 : 10 }}
            >
              <input
                type="text"
                className="search-input"
                style={{ paddingLeft: 10, height: 32, flex: 1 }}
                placeholder="New custom shelf name..."
                aria-label="New custom shelf name"
                value={newShelfName}
                onChange={(e) => {
                  setNewShelfName(e.target.value);
                  if (shelfError) setShelfError(null);
                }}
              />
              <button
                type="submit"
                className="btn btn-primary"
                style={{ height: 32, padding: "0 12px" }}
                disabled={creatingShelf || !newShelfName.trim()}
              >
                <Plus size={13} strokeWidth={2} aria-hidden="true" />
                Add
              </button>
            </form>
            {shelfError && (
              <p className="desk-meta" role="alert" style={{ margin: "0 0 10px" }}>
                {shelfError}
              </p>
            )}

            {shelves.length === 0 ? (
              <p className="desk-meta" style={{ margin: 0 }}>
                No custom shelves yet.
              </p>
            ) : (
              shelves.map((shelf) => (
                <div key={shelf.id} className="storage-row" style={{ padding: "8px 10px" }}>
                  <div className="storage-row-head" style={{ marginBottom: 0 }}>
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 8,
                        minWidth: 0,
                      }}
                    >
                      <Bookmark size={14} strokeWidth={1.75} aria-hidden="true" />
                      <span className="storage-row-label">{shelf.name}</span>
                      <span className="desk-meta">({shelf.bookCount})</span>
                    </span>
                    <div style={{ display: "inline-flex", gap: 6, flexShrink: 0 }}>
                      <button
                        type="button"
                        className="btn"
                        style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                        onClick={() => onManageShelfBooks(shelf)}
                      >
                        Books
                      </button>
                      <button
                        type="button"
                        className="btn btn-icon"
                        style={{ height: 24, width: 24 }}
                        title={`Delete "${shelf.name}"`}
                        aria-label={`Delete shelf ${shelf.name}`}
                        onClick={() => onRequestDeleteShelf(shelf)}
                      >
                        <Trash2 size={12} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>

          <div className="control-group">
            <div className="control-label">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <Server size={13} strokeWidth={1.75} aria-hidden="true" />
                Suwayomi Server
              </span>
            </div>

            <div
              className="segmented"
              role="group"
              aria-label="Suwayomi mode"
              style={{ display: "flex", width: "100%", marginBottom: 10 }}
            >
              {(
                [
                  ["bundled", "Built-in Portable"],
                  ["external", "External Server"],
                ] as ReadonlyArray<[SuwayomiMode, string]>
              ).map(([modeId, label]) => {
                const active = settings.suwayomiMode === modeId;
                return (
                  <button
                    key={modeId}
                    type="button"
                    className={`btn ${active ? "btn-active" : "btn-ghost"}`}
                    style={{ flex: 1, height: 32, borderRadius: 0 }}
                    aria-pressed={active}
                    disabled={suwayomiBusy}
                    onClick={() => {
                      setSuwayomiStatus(null);
                      setSuwayomiError(null);
                      onUpdateSettings({ suwayomiMode: modeId });
                    }}
                  >
                    {label}
                  </button>
                );
              })}
            </div>

            {settings.suwayomiMode === "bundled" ? (
              <div className="storage-row" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <p className="desk-meta" style={{ margin: 0 }}>
                  Runs Suwayomi-Server locally inside ./data/suwayomi/ (includes
                  Java). Starts silently when needed and shuts down automatically
                  when Olive Reader closes.
                </p>
                <div className="desk-meta" style={{ margin: 0, fontWeight: 600, color: "var(--ink-primary)" }}>
                  Status:{" "}
                  {runtimeStatus?.running
                    ? `Installed & Running (127.0.0.1:${runtimeStatus.port})`
                    : runtimeStatus?.installed
                      ? "Installed (Stopped)"
                      : "Not Installed"}
                  {runtimeStatus?.version ? ` · ${runtimeStatus.version}` : ""}
                  {runtimeStatus && runtimeStatus.diskSizeBytes > 0
                    ? ` · ${formatFileSize(runtimeStatus.diskSizeBytes)}`
                    : ""}
                </div>

                {suwayomiBusy && runtimeProgress && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <div className="desk-meta" style={{ margin: 0, fontSize: 11 }}>
                      {runtimeProgress.message}
                      {runtimeProgress.totalBytes > 0
                        ? ` (${formatFileSize(runtimeProgress.downloadedBytes)} / ${formatFileSize(runtimeProgress.totalBytes)})`
                        : ""}
                    </div>
                    <div className="progress-track" style={{ height: 6, borderRadius: 0 }}>
                      <div
                        className="progress-fill"
                        style={{
                          width: `${Math.min(100, Math.max(0, runtimeProgress.percent))}%`,
                          borderRadius: 0,
                        }}
                      />
                    </div>
                  </div>
                )}

                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {!runtimeStatus?.installed ? (
                    <button
                      type="button"
                      className="btn btn-primary"
                      style={{ flex: 1, height: 32 }}
                      disabled={suwayomiBusy}
                      onClick={() => void handleInstallBundled()}
                    >
                      {suwayomiBusy
                        ? "Installing..."
                        : "Install Built-in Engine (~328 MB)"}
                    </button>
                  ) : (
                    <>
                      {runtimeStatus.running ? (
                        <button
                          type="button"
                          className="btn"
                          style={{ flex: 1, height: 32 }}
                          disabled={suwayomiBusy}
                          onClick={() => void handleStopBundled()}
                        >
                          Stop Engine
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-primary"
                          style={{ flex: 1, height: 32 }}
                          disabled={suwayomiBusy}
                          onClick={() => void handleStartBundled()}
                        >
                          {suwayomiBusy ? "Starting..." : "Start Engine"}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn"
                        style={{ height: 32 }}
                        disabled={suwayomiBusy}
                        onClick={() => void handleRemoveBundled()}
                      >
                        <Trash2 size={13} strokeWidth={1.75} aria-hidden="true" />
                        Remove Engine
                      </button>
                    </>
                  )}
                </div>

                {suwayomiStatus && (
                  <div className="scan-banner" role="status" style={{ margin: 0 }}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <Check size={13} strokeWidth={2} aria-hidden="true" />
                      {suwayomiStatus}
                    </span>
                  </div>
                )}
                {suwayomiError && (
                  <div
                    className="desk-meta"
                    role="alert"
                    style={{ color: "var(--ink-primary)", margin: 0, whiteSpace: "pre-wrap" }}
                  >
                    {suwayomiError}
                  </div>
                )}
              </div>
            ) : (
              <div className="storage-row" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <p className="desk-meta" style={{ margin: 0 }}>
                  Connect to your own external Suwayomi-Server to browse and download
                  chapters into ./library/ as CBZ files. Byparr/FlareSolverr is
                  configured inside Suwayomi itself. Settings stay in ./data/settings.json.
                </p>
                <input
                  type="url"
                  className="search-input"
                  style={{ paddingLeft: 10, height: 32 }}
                  placeholder="http://127.0.0.1:4567"
                  aria-label="Suwayomi server URL"
                  value={suwayomiUrlInput}
                  onChange={(e) => {
                    setSuwayomiUrlInput(e.target.value);
                    setSuwayomiStatus(null);
                    setSuwayomiError(null);
                  }}
                />
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
                  <input
                    type="text"
                    className="search-input"
                    style={{ paddingLeft: 10, height: 32 }}
                    placeholder="Username (optional)"
                    aria-label="Suwayomi username"
                    value={suwayomiUserInput}
                    onChange={(e) => setSuwayomiUserInput(e.target.value)}
                  />
                  <input
                    type="password"
                    className="search-input"
                    style={{ paddingLeft: 10, height: 32 }}
                    placeholder="Password (optional)"
                    aria-label="Suwayomi password"
                    value={suwayomiPassInput}
                    onChange={(e) => setSuwayomiPassInput(e.target.value)}
                  />
                </div>
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ flex: 1, height: 32 }}
                    disabled={suwayomiBusy || !suwayomiUrlInput.trim()}
                    onClick={() => void handleTestSuwayomi()}
                  >
                    {suwayomiBusy ? "Testing..." : "Save & Test Connection"}
                  </button>
                  {(settings.suwayomiUrl || suwayomiUrlInput) && (
                    <button
                      type="button"
                      className="btn"
                      style={{ height: 32 }}
                      disabled={suwayomiBusy}
                      onClick={handleClearSuwayomi}
                    >
                      Clear
                    </button>
                  )}
                </div>
                {suwayomiStatus && (
                  <div className="scan-banner" role="status" style={{ margin: 0 }}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <Check size={13} strokeWidth={2} aria-hidden="true" />
                      {suwayomiStatus}
                    </span>
                  </div>
                )}
                {suwayomiError && (
                  <div
                    className="desk-meta"
                    role="alert"
                    style={{ color: "var(--ink-primary)", margin: 0 }}
                  >
                    {suwayomiError}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="control-group">
            <div className="control-label">AniList Tracking</div>
            <div className="storage-row" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <p className="desk-meta" style={{ margin: 0 }}>
                Link your AniList account to track manga and light novels. Each linked
                series can turn automatic updates on or off individually. Credentials
                stay in ./data/anilist.json.
              </p>

              {anilistStatus?.connected ? (
                <>
                  <div className="desk-meta" style={{ margin: 0, fontWeight: 600, color: "var(--ink-primary)" }}>
                    Connected as {anilistStatus.viewerName ?? "AniList user"}
                  </div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className={`btn ${anilistStatus.autoSyncEnabled ? "btn-active" : ""}`}
                      style={{ flex: 1, height: 32 }}
                      disabled={anilistBusy}
                      aria-pressed={anilistStatus.autoSyncEnabled}
                      onClick={() => void handleAniListToggleGlobalAutoSync()}
                    >
                      Auto-Update AniList: {anilistStatus.autoSyncEnabled ? "On" : "Off"}
                    </button>
                    <button
                      type="button"
                      className="btn"
                      style={{ height: 32 }}
                      disabled={anilistBusy}
                      onClick={() => void handleAniListDisconnect()}
                    >
                      Disconnect
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ height: 34 }}
                    disabled={anilistBusy}
                    onClick={() => void handleAniListSignIn()}
                  >
                    {anilistBusy ? "Opening AniList..." : "Sign in with AniList"}
                  </button>
                  <div style={{ display: "flex", gap: 6 }}>
                    <input
                      type="password"
                      className="search-input"
                      style={{ flex: 1, paddingLeft: 10, height: 32 }}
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
                      style={{ height: 32, whiteSpace: "nowrap" }}
                      disabled={anilistBusy || !anilistTokenInput.trim()}
                      onClick={() => void handleAniListConnect()}
                    >
                      Connect
                    </button>
                  </div>
                </>
              )}

              {anilistNotice && (
                <div className="scan-banner" role="status" style={{ margin: 0 }}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <Check size={13} strokeWidth={2} aria-hidden="true" />
                    {anilistNotice}
                  </span>
                </div>
              )}
              {anilistError && (
                <div
                  className="desk-meta"
                  role="alert"
                  style={{ color: "var(--ink-primary)", margin: 0 }}
                >
                  {anilistError}
                </div>
              )}
            </div>
          </div>

          <div className="control-group">
            <ShortcutEditor
              shortcuts={settings.shortcuts}
              onChange={(nextShortcuts) =>
                onUpdateSettings({ shortcuts: nextShortcuts })
              }
            />
          </div>

          <div className="control-group">
            <div className="control-label">Your Files & Backups</div>
            <p className="desk-meta" style={{ marginTop: 0, marginBottom: 12 }}>
              Everything in Olive Reader stays in one folder. Copy that folder to a
              USB drive or another PC to take your books, reading progress, and
              bookmarks with you.
            </p>
            {EVERYDAY_FOLDERS.map((entry) => (
              <div key={entry.label} className="storage-row">
                <div className="storage-row-head">
                  <span className="storage-row-label">{entry.label}</span>
                  <button
                    type="button"
                    className="btn"
                    style={{ height: 26, padding: "0 8px", fontSize: 11 }}
                    onClick={() => onOpenFolder(entry.target)}
                  >
                    <FolderOpen size={12} strokeWidth={1.75} aria-hidden="true" />
                    Open
                  </button>
                </div>
                <div className="storage-row-desc">{entry.description}</div>
              </div>
            ))}

            <details className="advanced-storage-disclosure">
              <summary className="advanced-storage-summary">
                <ChevronRight
                  size={14}
                  strokeWidth={1.75}
                  className="advanced-storage-chevron"
                  aria-hidden="true"
                />
                <span>Advanced & Troubleshooting</span>
              </summary>
              <div className="advanced-storage-body">
                {ADVANCED_FOLDERS.map((entry) => (
                  <div key={entry.label} className="storage-row">
                    <div className="storage-row-head">
                      <span className="storage-row-label">{entry.label}</span>
                      <button
                        type="button"
                        className="btn"
                        style={{ height: 26, padding: "0 8px", fontSize: 11 }}
                        onClick={() => onOpenFolder(entry.target)}
                      >
                        <FolderOpen size={12} strokeWidth={1.75} aria-hidden="true" />
                        Open
                      </button>
                    </div>
                    <div className="storage-row-desc">{entry.description}</div>
                  </div>
                ))}

                {paths && (
                  <div className="storage-row" style={{ marginBottom: 0 }}>
                    <div className="storage-row-head">
                      <span className="storage-row-label">Folder Location</span>
                      <button
                        type="button"
                        className="btn"
                        style={{ height: 26, padding: "0 8px", fontSize: 11 }}
                        onClick={() => void handleCopyRootPath()}
                      >
                        {copiedPath ? (
                          <Check size={12} strokeWidth={2} aria-hidden="true" />
                        ) : (
                          <Copy size={12} strokeWidth={1.75} aria-hidden="true" />
                        )}
                        {copiedPath ? "Copied" : "Copy"}
                      </button>
                    </div>
                    <div className="storage-row-path">{paths.root}</div>
                  </div>
                )}
              </div>
            </details>
          </div>
        </div>
      </aside>
    </>
  );
}
