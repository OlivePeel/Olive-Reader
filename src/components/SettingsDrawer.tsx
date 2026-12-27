import { useState, type FormEvent } from "react";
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
  Trash2,
  X,
} from "lucide-react";
import { CategoryIcon } from "../lib/categoryIcons";
import {
  addLibrarySource,
  createCustomCategory,
  pickFolderDialog,
  removeLibrarySource,
  toggleLibrarySource,
} from "../lib/ipc";
import { ShortcutEditor } from "./ShortcutEditor";
import {
  LIBRARY_CARD_SIZE_OPTIONS,
  THEME_OPTIONS,
  type AppSettings,
  type CategorySummary,
  type LibraryCardSize,
  type LibrarySourceDto,
  type LibrarySourceMode,
  type PortableFolderTarget,
  type PortablePathsDto,
  type ShelfSummary,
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
    label: "Offline Dictionaries",
    description: "Add extra dictionary files for offline word lookups.",
    target: "dictionaries",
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
    label: "Saved Notes & Exports",
    description: "Highlights and bookmarks you have exported.",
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

  const handleAddShelfSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const clean = newShelfName.trim();
    if (!clean || creatingShelf) return;
    setCreatingShelf(true);
    try {
      await onCreateShelf(clean);
      setNewShelfName("");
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
    const trimmed = sourcePath.trim();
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
              style={{ display: "flex", gap: 6, marginBottom: 10 }}
            >
              <input
                type="text"
                className="search-input"
                style={{ paddingLeft: 10, height: 32, flex: 1 }}
                placeholder="New custom shelf name..."
                aria-label="New custom shelf name"
                value={newShelfName}
                onChange={(e) => setNewShelfName(e.target.value)}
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
            <div className="control-label">Word Lookups</div>
            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: 10,
                padding: "10px 12px",
                border: "1px solid var(--border-subtle)",
                backgroundColor: "var(--bg-page)",
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={settings.onlineDictionaryEnabled}
                onChange={(e) =>
                  onUpdateSettings({ onlineDictionaryEnabled: e.target.checked })
                }
              />
              <span style={{ fontSize: 13 }}>
                Look up words online if the offline dictionary does not have them
                (off by default)
              </span>
            </label>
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
              notes with you.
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
