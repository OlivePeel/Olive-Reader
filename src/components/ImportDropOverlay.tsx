import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  FilePlus,
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Images,
  Link2,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  addBooksToShelf,
  copyLibraryItemsBatch,
  createShelf,
  formatFileSize,
  inspectImportSelection,
  linkLibraryItemsBatch,
  pickBookFilesDialog,
  pickFolderDialog,
} from "../lib/ipc";
import { FolderAssignmentModal } from "./FolderAssignmentModal";
import type {
  CategorySummary,
  CopyLibraryItemInput,
  LibrarySourceMode,
  LinkLibraryItemInput,
  ScanSummary,
  SelectionInspectionResult,
  ShelfSummary,
} from "../types/olive";

export interface ImportedFileResultDto {
  sourcePath: string;
  relativePath: string;
  skippedReason: string | null;
}

export interface ImportCommandResult {
  imported: ImportedFileResultDto[];
  skipped: ImportedFileResultDto[];
  categoryFolder: string;
  seriesName: string | null;
  scan: ScanSummary;
}

export interface ImportDropOverlayProps {
  open: boolean;
  categories: CategorySummary[];
  shelves?: ShelfSummary[];
  initialPaths?: string[];
  defaultCategoryFolder?: string;
  onClose: () => void;
  onImported: (result: ImportCommandResult) => void;
  onCategoryCreated?: (category: CategorySummary) => void;
  onShelfCreated?: () => void;
  onSourcesChanged?: (addedBookIds?: number[]) => void;
}

type ImportMode = "link" | "copy";

const CREATE_NEW_SENTINEL = "__olive_create_new_category__";
const CREATE_NEW_SHELF_SENTINEL = "__olive_create_new_shelf__";

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function getBaseName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function inferFormatTag(filePath: string): string {
  const base = getBaseName(filePath);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "FOLDER";
  return base.slice(dot + 1).toUpperCase();
}

function cleanUserPath(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function ImportDropOverlay({
  open,
  categories,
  shelves = [],
  initialPaths,
  defaultCategoryFolder,
  onClose,
  onImported,
  onCategoryCreated,
  onShelfCreated,
  onSourcesChanged,
}: ImportDropOverlayProps) {
  const fallbackCategory =
    defaultCategoryFolder || categories[0]?.folderName || "Books";
  const defaultMatchingCat = categories.find(
    (c) => c.folderName === defaultCategoryFolder
  );

  const [mode, setMode] = useState<ImportMode>("link");
  const [queuedPaths, setQueuedPaths] = useState<string[]>([]);
  const [selectedCategory, setSelectedCategory] =
    useState<string>(fallbackCategory);
  const [customCategoryName, setCustomCategoryName] = useState<string>("");
  const [seriesName, setSeriesName] = useState<string>("");
  const [isDragHover, setIsDragHover] = useState<boolean>(false);
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<ImportCommandResult | null>(
    null
  );

  // Link Existing Folder state (default mode)
  const [linkPathInput, setLinkPathInput] = useState<string>("");
  const [linkInspection, setLinkInspection] =
    useState<SelectionInspectionResult | null>(null);
  const [linkMode, setLinkMode] = useState<LibrarySourceMode>("category");
  const [linkCategorySlug, setLinkCategorySlug] = useState<string>(
    defaultMatchingCat?.slug ?? categories[0]?.slug ?? "books"
  );
  const [linkCustomCategoryName, setLinkCustomCategoryName] =
    useState<string>("");
  const [linkNotice, setLinkNotice] = useState<string | null>(null);
  const [previewExpanded, setPreviewExpanded] = useState<boolean>(true);

  // Assignment popup state
  const [assignmentOpen, setAssignmentOpen] = useState<boolean>(false);
  const [assignmentMode, setAssignmentMode] = useState<ImportMode>("link");
  const [assignmentInspection, setAssignmentInspection] =
    useState<SelectionInspectionResult | null>(null);

  // Optional custom shelf assignment (shared by both Link & Copy)
  const [selectedShelfValue, setSelectedShelfValue] = useState<string>("");
  const [newShelfName, setNewShelfName] = useState<string>("");

  const runInspection = useCallback(
    async (paths: string[], targetMode: ImportMode) => {
      const cleaned = Array.from(
        new Set(paths.map(cleanUserPath).filter(Boolean))
      );
      if (cleaned.length === 0) return;

      setErrorMessage(null);
      setLinkNotice(null);
      setImportResult(null);

      if (!isTauriRuntime()) {
        if (targetMode === "link") {
          setLinkPathInput(cleaned[0]);
        } else {
          setQueuedPaths((prev) => Array.from(new Set([...prev, ...cleaned])));
        }
        return;
      }

      setIsBusy(true);
      try {
        const result = await inspectImportSelection(cleaned);
        if (
          result.folders.length === 0 &&
          result.standaloneFiles.length === 0
        ) {
          setErrorMessage(
            "No supported books, manga, documents, or image folders were found in your selection."
          );
          return;
        }

        if (result.needsFolderAssignmentPopup) {
          setAssignmentMode(targetMode);
          setAssignmentInspection(result);
          setAssignmentOpen(true);
          return;
        }

        if (targetMode === "link") {
          setLinkInspection(result);
          const singleFolder = result.folders[0];
          const singleFile = result.standaloneFiles[0];
          if (singleFolder) {
            setLinkPathInput(singleFolder.path);
            setLinkMode("category");
            if (singleFolder.suggestedCategorySlug) {
              setLinkCategorySlug(singleFolder.suggestedCategorySlug);
            }
          } else if (singleFile) {
            setLinkPathInput(singleFile.path);
            setLinkMode("file");
            if (singleFile.suggestedCategorySlug) {
              setLinkCategorySlug(singleFile.suggestedCategorySlug);
            }
          }
          setPreviewExpanded(true);
        } else {
          setQueuedPaths((prev) => Array.from(new Set([...prev, ...cleaned])));
          const suggestedSlug =
            result.folders[0]?.suggestedCategorySlug ??
            result.standaloneFiles[0]?.suggestedCategorySlug;
          if (suggestedSlug) {
            const matchedCat = categories.find((c) => c.slug === suggestedSlug);
            if (matchedCat) {
              setSelectedCategory(matchedCat.folderName);
            }
          }
        }
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : String(err));
      } finally {
        setIsBusy(false);
      }
    },
    [categories]
  );

  const prevOpenRef = useRef(false);

  // Reset feedback and hydrate pre-dropped paths only on open transition (false -> true)
  // so creating a new category inside the overlay never wipes state or re-opens assignment.
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!open || wasOpen) return;

    setMode("link");
    setErrorMessage(null);
    setImportResult(null);
    setLinkNotice(null);
    setLinkInspection(null);
    setLinkPathInput("");
    setLinkMode("category");
    setAssignmentOpen(false);
    setAssignmentInspection(null);
    setQueuedPaths([]);
    setSeriesName("");
    setCustomCategoryName("");
    setIsDragHover(false);
    setSelectedCategory(
      defaultCategoryFolder || categories[0]?.folderName || "Books"
    );
    const matchingCat = categories.find(
      (c) => c.folderName === defaultCategoryFolder
    );
    setLinkCategorySlug(matchingCat?.slug ?? categories[0]?.slug ?? "books");
    setLinkCustomCategoryName("");
    setSelectedShelfValue("");
    setNewShelfName("");

    if (initialPaths && initialPaths.length > 0) {
      void runInspection(initialPaths, "link");
    }
  }, [open, initialPaths, defaultCategoryFolder, categories, runInspection]);

  // Listen to native Tauri drag-and-drop events while the overlay is open
  // (paused while the assignment modal is visible).
  useEffect(() => {
    if (!open || assignmentOpen || !isTauriRuntime()) return;

    let unlisten: (() => void) | null = null;
    let active = true;

    (async () => {
      try {
        const stop = await getCurrentWebview().onDragDropEvent((event) => {
          if (!active) return;
          if (event.payload.type === "enter") {
            setIsDragHover(true);
          } else if (event.payload.type === "leave") {
            setIsDragHover(false);
          } else if (event.payload.type === "drop") {
            setIsDragHover(false);
            const incoming = event.payload.paths ?? [];
            if (incoming.length > 0) {
              void runInspection(incoming, mode);
            }
          }
        });
        if (active) {
          unlisten = stop;
        } else {
          stop();
        }
      } catch (err) {
        console.error("Failed to attach drag-drop listener:", err);
      }
    })();

    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, [open, assignmentOpen, mode, runInspection]);

  // Escape dismissal (only when assignment modal is closed).
  useEffect(() => {
    if (!open || assignmentOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isBusy) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, assignmentOpen, isBusy, onClose]);

  const isCreatingNewCategory = selectedCategory === CREATE_NEW_SENTINEL;
  const effectiveCategoryFolder = isCreatingNewCategory
    ? customCategoryName.trim()
    : selectedCategory;

  const destinationPreview = useMemo(() => {
    const cat = effectiveCategoryFolder || "<Category>";
    const ser = seriesName.trim();
    return ser ? `./library/${cat}/${ser}/` : `./library/${cat}/`;
  }, [effectiveCategoryFolder, seriesName]);

  const singleLinkPreviewFiles = useMemo(() => {
    if (!linkInspection) return [];
    if (linkInspection.standaloneFiles.length > 0) {
      return linkInspection.standaloneFiles;
    }
    return linkInspection.folders[0]?.directFiles ?? [];
  }, [linkInspection]);

  if (!open) {
    return null;
  }

  const handleBrowseFolderForLink = async () => {
    setErrorMessage(null);
    setLinkNotice(null);
    try {
      const picked = await pickFolderDialog();
      if (picked) {
        setLinkPathInput(picked);
        await runInspection([picked], "link");
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const handleChooseFilesForCopy = async () => {
    setErrorMessage(null);
    try {
      const picked = await pickBookFilesDialog();
      if (picked.length > 0) {
        setQueuedPaths((prev) => Array.from(new Set([...prev, ...picked.map(cleanUserPath).filter(Boolean)])));
        setImportResult(null);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const handleChooseFolderForCopy = async () => {
    setErrorMessage(null);
    try {
      const picked = await pickFolderDialog();
      if (picked) {
        await runInspection([picked], "copy");
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRemoveQueuedPath = (target: string) => {
    setQueuedPaths((prev) => prev.filter((p) => p !== target));
  };

  const resolveTargetShelfId = async (
    shelfVal: string,
    shelfNameInput: string
  ): Promise<number | null> => {
    if (!shelfVal) return null;
    if (shelfVal === CREATE_NEW_SHELF_SENTINEL) {
      const clean = shelfNameInput.trim();
      if (!clean) {
        throw new Error("Please enter a name for the new custom shelf.");
      }
      const createdShelf = await createShelf(clean);
      onShelfCreated?.();
      return createdShelf.id;
    }
    const parsed = Number.parseInt(shelfVal, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  };

  const executeBatchLink = async (
    items: LinkLibraryItemInput[],
    shelfVal: string,
    shelfNameInput: string
  ) => {
    setIsBusy(true);
    setErrorMessage(null);
    setLinkNotice(null);

    try {
      const targetShelfId = await resolveTargetShelfId(shelfVal, shelfNameInput);
      const result = await linkLibraryItemsBatch(items);

      if (items.some((it) => it.createCategoryName)) {
        onCategoryCreated?.({
          id: 0,
          name: "",
          slug: "",
          folderName: "",
          kind: "book",
          sortOrder: 100,
          isDefault: false,
          bookCount: 0,
        });
      }

      if (targetShelfId && result.scan.addedBookIds?.length) {
        await addBooksToShelf(targetShelfId, result.scan.addedBookIds);
        onShelfCreated?.();
      }

      setAssignmentOpen(false);
      setAssignmentInspection(null);
      setLinkInspection(null);
      setLinkPathInput("");
      setLinkCustomCategoryName("");

      const linkedCount = result.createdSources.length;
      const skippedCount = result.skipped.length;
      const addedBooks = result.scan.added;
      setLinkNotice(
        `Linked ${linkedCount} ${linkedCount === 1 ? "item" : "items"} (${addedBooks} new ${
          addedBooks === 1 ? "book" : "books"
        } found)${
          skippedCount > 0 ? `, ${skippedCount} skipped` : ""
        }. Your original files were not moved.`
      );
      onSourcesChanged?.(result.scan.addedBookIds);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setIsBusy(false);
    }
  };

  const executeBatchCopy = async (
    items: CopyLibraryItemInput[],
    shelfVal: string,
    shelfNameInput: string,
    displayCategoryFolder: string
  ) => {
    setIsBusy(true);
    setErrorMessage(null);
    setImportResult(null);

    try {
      const targetShelfId = await resolveTargetShelfId(shelfVal, shelfNameInput);
      const result = await copyLibraryItemsBatch(items);

      if (items.some((it) => it.createCategoryName)) {
        onCategoryCreated?.({
          id: 0,
          name: "",
          slug: "",
          folderName: "",
          kind: "book",
          sortOrder: 100,
          isDefault: false,
          bookCount: 0,
        });
      }

      if (targetShelfId && result.scan.addedBookIds?.length) {
        await addBooksToShelf(targetShelfId, result.scan.addedBookIds);
        onShelfCreated?.();
      }

      setAssignmentOpen(false);
      setAssignmentInspection(null);
      setQueuedPaths([]);

      const wrapped: ImportCommandResult = {
        imported: result.imported,
        skipped: result.skipped,
        categoryFolder: displayCategoryFolder,
        seriesName: seriesName.trim() || null,
        scan: result.scan,
      };
      setImportResult(wrapped);
      onImported(wrapped);
    } catch (err) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : String(err) || "Failed to import selected items."
      );
    } finally {
      setIsBusy(false);
    }
  };

  const handleLinkSubmit = async () => {
    const trimmed = cleanUserPath(linkPathInput);
    if (!trimmed) {
      setErrorMessage("Choose or enter an existing folder path to link.");
      return;
    }

    // If path was typed/pasted manually without inspecting yet, inspect it first
    // so multiple files or subfolders trigger the assignment popup automatically.
    if (!linkInspection && isTauriRuntime()) {
      setIsBusy(true);
      setErrorMessage(null);
      try {
        const result = await inspectImportSelection([trimmed]);
        if (result.folders.length === 0 && result.standaloneFiles.length === 0) {
          setErrorMessage(
            "No supported books, manga, documents, or image folders were found at that path."
          );
          setIsBusy(false);
          return;
        }
        if (result.needsFolderAssignmentPopup) {
          setAssignmentMode("link");
          setAssignmentInspection(result);
          setAssignmentOpen(true);
          setIsBusy(false);
          return;
        }
        setLinkInspection(result);
        const singleFile = result.standaloneFiles[0];
        if (singleFile) {
          setLinkMode("file");
          if (linkCategorySlug === CREATE_NEW_SENTINEL && !linkCustomCategoryName.trim()) {
            setErrorMessage("Please enter a name for the new library folder.");
            setIsBusy(false);
            return;
          }
          setIsBusy(false);
          await executeBatchLink(
            [
              {
                path: singleFile.path,
                mode: "file",
                categorySlug:
                  linkCategorySlug === CREATE_NEW_SENTINEL ? null : linkCategorySlug,
                createCategoryName:
                  linkCategorySlug === CREATE_NEW_SENTINEL
                    ? linkCustomCategoryName.trim()
                    : null,
                label: singleFile.name,
              },
            ],
            selectedShelfValue,
            newShelfName
          );
          return;
        }
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : String(err));
        setIsBusy(false);
        return;
      }
      setIsBusy(false);
    }

    if (
      linkMode !== "root" &&
      linkCategorySlug === CREATE_NEW_SENTINEL &&
      !linkCustomCategoryName.trim()
    ) {
      setErrorMessage("Please enter a name for the new library folder.");
      return;
    }

    const item: LinkLibraryItemInput = {
      path: trimmed,
      mode: linkMode,
      categorySlug:
        linkMode !== "root" && linkCategorySlug !== CREATE_NEW_SENTINEL
          ? linkCategorySlug
          : null,
      createCategoryName:
        linkMode !== "root" && linkCategorySlug === CREATE_NEW_SENTINEL
          ? linkCustomCategoryName.trim()
          : null,
      label: getBaseName(trimmed),
    };

    await executeBatchLink([item], selectedShelfValue, newShelfName);
  };

  const handleCopySubmit = async () => {
    if (queuedPaths.length === 0) {
      setErrorMessage("Choose files or folders, or drag them into the dropzone.");
      return;
    }
    if (!effectiveCategoryFolder) {
      setErrorMessage("Please enter a valid target library folder name.");
      return;
    }

    if (queuedPaths.length > 1 && isTauriRuntime()) {
      setIsBusy(true);
      setErrorMessage(null);
      try {
        const inspected = await inspectImportSelection(queuedPaths);
        if (inspected.needsFolderAssignmentPopup) {
          setAssignmentMode("copy");
          setAssignmentInspection(inspected);
          setAssignmentOpen(true);
          return;
        }
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : String(err));
        return;
      } finally {
        setIsBusy(false);
      }
    }

    const matchedCat = categories.find(
      (c) => c.folderName === effectiveCategoryFolder
    );
    const items: CopyLibraryItemInput[] = queuedPaths.map((p) => ({
      path: p,
      categorySlug: isCreatingNewCategory
        ? null
        : matchedCat?.slug ?? effectiveCategoryFolder,
      createCategoryName: isCreatingNewCategory ? effectiveCategoryFolder : null,
      seriesName: seriesName.trim() || null,
    }));

    await executeBatchCopy(
      items,
      selectedShelfValue,
      newShelfName,
      effectiveCategoryFolder
    );
  };

  const isSingleFileLink = linkMode === "file";

  return (
    <>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Add books and manga to Olive Reader"
        onClick={(e) => {
          if (e.target === e.currentTarget && !isBusy && !assignmentOpen) {
            onClose();
          }
        }}
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragHover(true);
        }}
        onDragLeave={() => setIsDragHover(false)}
        onDrop={(e) => {
          e.preventDefault();
          setIsDragHover(false);
        }}
        style={{
          position: "fixed",
          inset: 0,
          zIndex: 50,
          display: "grid",
          placeItems: "center",
          padding: 20,
          backgroundColor: "var(--bg-backdrop)",
          borderRadius: 0,
        }}
      >
        <div
          style={{
            width: "min(620px, 100%)",
            maxHeight: "calc(100dvh - 40px)",
            display: "flex",
            flexDirection: "column",
            backgroundColor: "var(--bg-surface)",
            border: "1px solid var(--border-strong)",
            boxShadow: "0 18px 48px rgba(0, 0, 0, 0.28)",
            borderRadius: 0,
          }}
        >
          {/* Header */}
          <header
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              height: 52,
              padding: "0 14px 0 18px",
              borderBottom: "1px solid var(--border-subtle)",
              flexShrink: 0,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <FolderInput size={16} strokeWidth={1.75} aria-hidden="true" />
              <h2 className="drawer-title">Add to Library</h2>
            </div>
            <button
              type="button"
              className="btn btn-icon btn-ghost"
              onClick={onClose}
              disabled={isBusy}
              aria-label="Close import dialog"
            >
              <X size={16} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </header>

          {/* Mode Switcher: Link Existing Folder is default (left) */}
          <div
            className="segmented"
            role="tablist"
            aria-label="Import mode"
            style={{
              width: "100%",
              borderTop: 0,
              borderLeft: 0,
              borderRight: 0,
              borderBottom: "1px solid var(--border-subtle)",
              flexShrink: 0,
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === "link"}
              className={`btn ${mode === "link" ? "btn-active" : "btn-ghost"}`}
              style={{ flex: 1, height: 38, border: 0 }}
              onClick={() => {
                setMode("link");
                setErrorMessage(null);
              }}
            >
              <Link2 size={14} strokeWidth={1.75} aria-hidden="true" />
              Link Existing Folder
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "copy"}
              className={`btn ${mode === "copy" ? "btn-active" : "btn-ghost"}`}
              style={{ flex: 1, height: 38, border: 0 }}
              onClick={() => {
                setMode("copy");
                setErrorMessage(null);
              }}
            >
              <Upload size={14} strokeWidth={1.75} aria-hidden="true" />
              Copy into ./library/
            </button>
          </div>

          {/* Body */}
          <div className="drawer-body olive-scroll">
            {mode === "link" ? (
              <>
                <p className="desk-meta" style={{ marginTop: 0, marginBottom: 14 }}>
                  Read books from a folder you already have without copying or
                  moving files. When multiple files or subfolders are detected,
                  you can assign each one to its own library folder.
                </p>

                <div className="control-group">
                  <div className="control-label">Folder to Link</div>
                  <div style={{ display: "flex", gap: 8 }}>
                    <input
                      type="text"
                      className="search-input"
                      style={{ paddingLeft: 10, flex: 1 }}
                      placeholder="Choose a folder on your PC..."
                      aria-label="Folder path to link"
                      value={linkPathInput}
                      onChange={(e) => {
                        setLinkPathInput(e.target.value);
                        setLinkInspection(null);
                        setLinkMode("category");
                      }}
                      disabled={isBusy}
                    />
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void handleBrowseFolderForLink()}
                      disabled={isBusy}
                    >
                      <FolderOpen size={14} strokeWidth={1.75} aria-hidden="true" />
                      Browse...
                    </button>
                  </div>
                </div>

                {/* Viewable files preview when a single item is detected */}
                {linkInspection && singleLinkPreviewFiles.length > 0 && (
                  <div className="control-group">
                    <button
                      type="button"
                      className="btn btn-ghost"
                      style={{
                        width: "100%",
                        justifyContent: "space-between",
                        padding: "4px 6px",
                        height: 28,
                        border: "1px solid var(--border-subtle)",
                        backgroundColor: "var(--bg-page)",
                        fontSize: 12,
                      }}
                      onClick={() => setPreviewExpanded((prev) => !prev)}
                    >
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 6,
                          fontWeight: 600,
                        }}
                      >
                        {previewExpanded ? (
                          <ChevronDown size={13} strokeWidth={1.75} aria-hidden="true" />
                        ) : (
                          <ChevronRight size={13} strokeWidth={1.75} aria-hidden="true" />
                        )}
                        Detected Item ({singleLinkPreviewFiles.length})
                      </span>
                      <span className="desk-meta" style={{ fontSize: 11 }}>
                        {isSingleFileLink ? "Single file" : "Folder"}
                      </span>
                    </button>

                    {previewExpanded && (
                      <div
                        style={{
                          border: "1px solid var(--border-subtle)",
                          borderTop: 0,
                          backgroundColor: "var(--bg-page)",
                          maxHeight: 150,
                          overflowY: "auto",
                        }}
                        className="olive-scroll"
                      >
                        {singleLinkPreviewFiles.map((f) => (
                          <div
                            key={f.path}
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 8,
                              padding: "6px 10px",
                              borderBottom: "1px solid var(--border-subtle)",
                              fontSize: 12,
                            }}
                          >
                            <span
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: 6,
                                minWidth: 0,
                              }}
                            >
                              {f.isImageFolder ? (
                                <Images size={13} strokeWidth={1.75} style={{ color: "var(--accent)", flexShrink: 0 }} aria-hidden="true" />
                              ) : (
                                <FileText size={13} strokeWidth={1.75} style={{ color: "var(--ink-secondary)", flexShrink: 0 }} aria-hidden="true" />
                              )}
                              <span
                                style={{
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                                title={f.path}
                              >
                                {f.name}
                              </span>
                            </span>
                            <span
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: 6,
                                flexShrink: 0,
                              }}
                            >
                              <span className="book-cover-format" style={{ alignSelf: "center" }}>
                                {f.isImageFolder ? "IMG CHAPTER" : f.format.toUpperCase()}
                              </span>
                              <span className="desk-meta" style={{ fontSize: 11 }}>
                                {formatFileSize(f.fileSize)}
                              </span>
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                <div className="control-group">
                  <div className="control-label">Library Folder</div>
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns:
                        linkMode === "category" ? "1fr 1fr" : "1fr",
                      gap: 8,
                      marginBottom:
                        linkMode !== "root" &&
                        linkCategorySlug === CREATE_NEW_SENTINEL
                          ? 8
                          : 0,
                    }}
                  >
                    {!isSingleFileLink && (
                      <select
                        className="select-field"
                        aria-label="Folder organization"
                        value={linkMode}
                        onChange={(e) =>
                          setLinkMode(e.target.value as LibrarySourceMode)
                        }
                        disabled={isBusy}
                      >
                        <option value="category">
                          Put all books in one library folder
                        </option>
                        <option value="root">
                          Keep existing subfolders (Books, Manga, etc.)
                        </option>
                      </select>
                    )}

                    {linkMode !== "root" && (
                      <select
                        className="select-field"
                        aria-label="Target library folder for linked folder"
                        value={linkCategorySlug}
                        onChange={(e) => setLinkCategorySlug(e.target.value)}
                        disabled={isBusy}
                      >
                        {categories.map((cat) => (
                          <option key={cat.id} value={cat.slug}>
                            {cat.name}
                          </option>
                        ))}
                        <option value={CREATE_NEW_SENTINEL}>
                          + Create New Library Folder...
                        </option>
                      </select>
                    )}
                  </div>

                  {linkMode !== "root" &&
                    linkCategorySlug === CREATE_NEW_SENTINEL && (
                      <input
                        type="text"
                        className="search-input"
                        style={{ paddingLeft: 10 }}
                        placeholder="New library folder name (e.g. Magazines)"
                        aria-label="New library folder name for link"
                        value={linkCustomCategoryName}
                        onChange={(e) =>
                          setLinkCustomCategoryName(e.target.value)
                        }
                        disabled={isBusy}
                      />
                    )}
                </div>

                <div className="control-group" style={{ marginBottom: 12 }}>
                  <div className="control-label">
                    Also Add to Custom Shelf (optional)
                  </div>
                  <select
                    className="select-field"
                    style={{ width: "100%", marginBottom: 8 }}
                    aria-label="Optional custom shelf for linked books"
                    value={selectedShelfValue}
                    onChange={(e) => setSelectedShelfValue(e.target.value)}
                    disabled={isBusy}
                  >
                    <option value="">None (no custom shelf)</option>
                    {shelves.map((shelf) => (
                      <option key={shelf.id} value={String(shelf.id)}>
                        {shelf.name}
                      </option>
                    ))}
                    <option value={CREATE_NEW_SHELF_SENTINEL}>
                      + Create New Custom Shelf...
                    </option>
                  </select>
                  {selectedShelfValue === CREATE_NEW_SHELF_SENTINEL && (
                    <input
                      type="text"
                      className="search-input"
                      style={{ paddingLeft: 10 }}
                      placeholder="New custom shelf name (e.g. Favorites)"
                      aria-label="New custom shelf name for linked books"
                      value={newShelfName}
                      onChange={(e) => setNewShelfName(e.target.value)}
                      disabled={isBusy}
                    />
                  )}
                </div>

                {linkNotice && (
                  <div className="scan-banner" role="status">
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 6,
                      }}
                    >
                      <Check size={14} strokeWidth={2} aria-hidden="true" />
                      {linkNotice}
                    </span>
                  </div>
                )}
              </>
            ) : (
              <>
                {/* Native Dropzone + Windows Explorer Pickers */}
                <div
                  style={{
                    padding: "22px 18px",
                    marginBottom: 16,
                    border: `1px dashed ${
                      isDragHover ? "var(--accent)" : "var(--border-strong)"
                    }`,
                    backgroundColor: isDragHover
                      ? "var(--accent-soft)"
                      : "var(--bg-page)",
                    textAlign: "center",
                  }}
                >
                  <Upload
                    size={20}
                    strokeWidth={1.75}
                    style={{ color: "var(--accent)", marginBottom: 8 }}
                    aria-hidden="true"
                  />
                  <div
                    style={{
                      fontFamily: "var(--font-serif)",
                      fontSize: 15,
                      fontWeight: 600,
                      marginBottom: 4,
                    }}
                  >
                    Drop books, manga, or chapter folders here
                  </div>
                  <div className="desk-meta" style={{ marginBottom: 14 }}>
                    Supports EPUB, CBZ, CBR, CB7, TXT, Markdown, and image
                    folders. Originals stay untouched.
                  </div>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "center",
                      gap: 8,
                      flexWrap: "wrap",
                    }}
                  >
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void handleChooseFilesForCopy()}
                      disabled={isBusy}
                    >
                      <FilePlus size={14} strokeWidth={1.75} aria-hidden="true" />
                      Choose Files...
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void handleChooseFolderForCopy()}
                      disabled={isBusy}
                    >
                      <FolderOpen size={14} strokeWidth={1.75} aria-hidden="true" />
                      Choose Folder...
                    </button>
                  </div>
                </div>

                {/* Queued Items */}
                {queuedPaths.length > 0 && (
                  <div className="control-group">
                    <div className="control-label">
                      <span>Queued Items ({queuedPaths.length})</span>
                      <button
                        type="button"
                        className="btn btn-ghost"
                        style={{ height: 22, padding: "0 6px", fontSize: 11 }}
                        onClick={() => setQueuedPaths([])}
                        disabled={isBusy}
                      >
                        Clear All
                      </button>
                    </div>
                    <div
                      style={{
                        border: "1px solid var(--border-subtle)",
                        backgroundColor: "var(--bg-page)",
                      }}
                    >
                      {queuedPaths.map((itemPath) => (
                        <div
                          key={itemPath}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                            padding: "7px 10px",
                            borderBottom: "1px solid var(--border-subtle)",
                          }}
                        >
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: 8,
                              minWidth: 0,
                            }}
                          >
                            {inferFormatTag(itemPath) === "FOLDER" ? (
                              <Folder
                                size={13}
                                strokeWidth={1.75}
                                style={{ flexShrink: 0, color: "var(--accent)" }}
                                aria-hidden="true"
                              />
                            ) : (
                              <FileText
                                size={13}
                                strokeWidth={1.75}
                                style={{
                                  flexShrink: 0,
                                  color: "var(--ink-secondary)",
                                }}
                                aria-hidden="true"
                              />
                            )}
                            <span
                              style={{
                                fontSize: 12,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                              title={itemPath}
                            >
                              {getBaseName(itemPath)}
                            </span>
                            <span
                              className="book-cover-format"
                              style={{ alignSelf: "center", flexShrink: 0 }}
                            >
                              {inferFormatTag(itemPath)}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="btn btn-icon btn-ghost"
                            style={{ width: 24, height: 24 }}
                            onClick={() => handleRemoveQueuedPath(itemPath)}
                            disabled={isBusy}
                            aria-label={`Remove ${getBaseName(itemPath)}`}
                          >
                            <Trash2 size={12} strokeWidth={1.75} aria-hidden="true" />
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Destination */}
                <div className="control-group" style={{ marginBottom: 12 }}>
                  <div className="control-label">Library Folder</div>
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "1fr 1fr",
                      gap: 8,
                      marginBottom: 8,
                    }}
                  >
                    <select
                      className="select-field"
                      aria-label="Target library folder"
                      value={selectedCategory}
                      onChange={(e) => setSelectedCategory(e.target.value)}
                      disabled={isBusy}
                    >
                      {categories.map((cat) => (
                        <option key={cat.id} value={cat.folderName}>
                          {cat.name}
                        </option>
                      ))}
                      <option value={CREATE_NEW_SENTINEL}>
                        + Create New Library Folder...
                      </option>
                    </select>

                    <input
                      type="text"
                      className="search-input"
                      style={{ paddingLeft: 10 }}
                      placeholder="Series subfolder (optional)"
                      aria-label="Series subfolder"
                      value={seriesName}
                      onChange={(e) => setSeriesName(e.target.value)}
                      disabled={isBusy}
                    />
                  </div>

                  {isCreatingNewCategory && (
                    <div style={{ marginBottom: 8 }}>
                      <input
                        type="text"
                        className="search-input"
                        style={{ paddingLeft: 10 }}
                        placeholder="New library folder name (e.g. Magazines)"
                        aria-label="New library folder name"
                        value={customCategoryName}
                        onChange={(e) => setCustomCategoryName(e.target.value)}
                        disabled={isBusy}
                      />
                    </div>
                  )}

                  <div className="path-box" style={{ marginBottom: 0 }}>
                    {destinationPreview}
                  </div>
                </div>

                {/* Optional Custom Shelf */}
                <div className="control-group" style={{ marginBottom: 12 }}>
                  <div className="control-label">
                    Also Add to Custom Shelf (optional)
                  </div>
                  <select
                    className="select-field"
                    style={{ width: "100%", marginBottom: 8 }}
                    aria-label="Optional custom shelf"
                    value={selectedShelfValue}
                    onChange={(e) => setSelectedShelfValue(e.target.value)}
                    disabled={isBusy}
                  >
                    <option value="">None (no custom shelf)</option>
                    {shelves.map((shelf) => (
                      <option key={shelf.id} value={String(shelf.id)}>
                        {shelf.name}
                      </option>
                    ))}
                    <option value={CREATE_NEW_SHELF_SENTINEL}>
                      + Create New Custom Shelf...
                    </option>
                  </select>
                  {selectedShelfValue === CREATE_NEW_SHELF_SENTINEL && (
                    <input
                      type="text"
                      className="search-input"
                      style={{ paddingLeft: 10 }}
                      placeholder="New custom shelf name (e.g. Favorites)"
                      aria-label="New custom shelf name"
                      value={newShelfName}
                      onChange={(e) => setNewShelfName(e.target.value)}
                      disabled={isBusy}
                    />
                  )}
                </div>

                {importResult && (
                  <div className="scan-banner" role="status">
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 6,
                      }}
                    >
                      <Check size={14} strokeWidth={2} aria-hidden="true" />
                      Imported {importResult.imported.length}{" "}
                      {importResult.imported.length === 1 ? "item" : "items"} into{" "}
                      {importResult.categoryFolder}
                      {importResult.skipped.length > 0
                        ? ` (${importResult.skipped.length} skipped)`
                        : ""}
                      .
                    </span>
                  </div>
                )}
              </>
            )}

            {errorMessage && !assignmentOpen && (
              <div
                role="alert"
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  marginTop: 10,
                  padding: "9px 12px",
                  border: "1px solid var(--ink-primary)",
                  backgroundColor: "var(--bg-page)",
                  fontSize: 12,
                  color: "var(--ink-primary)",
                }}
              >
                <AlertTriangle size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>{errorMessage}</span>
              </div>
            )}
          </div>

          {/* Footer */}
          <footer
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "flex-end",
              gap: 8,
              padding: "12px 18px",
              borderTop: "1px solid var(--border-subtle)",
              flexShrink: 0,
            }}
          >
            <button
              type="button"
              className="btn"
              onClick={onClose}
              disabled={isBusy}
            >
              {importResult || linkNotice ? "Done" : "Cancel"}
            </button>
            {mode === "link" ? (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleLinkSubmit()}
                disabled={isBusy || !linkPathInput.trim()}
              >
                <Link2 size={14} strokeWidth={1.75} aria-hidden="true" />
                {isBusy ? "Scanning..." : "Link & Scan Folder"}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleCopySubmit()}
                disabled={isBusy || queuedPaths.length === 0}
              >
                <FolderPlus size={14} strokeWidth={1.75} aria-hidden="true" />
                {isBusy
                  ? "Importing..."
                  : `Import ${queuedPaths.length > 0 ? queuedPaths.length : ""} ${
                      queuedPaths.length === 1 ? "Item" : "Items"
                    }`.replace(/\s+/g, " ")}
              </button>
            )}
          </footer>
        </div>
      </div>

      {assignmentInspection && (
        <FolderAssignmentModal
          open={assignmentOpen}
          mode={assignmentMode}
          inspection={assignmentInspection}
          categories={categories}
          shelves={shelves}
          initialShelfValue={selectedShelfValue}
          initialNewShelfName={newShelfName}
          defaultCopyCategorySlug={
            isCreatingNewCategory
              ? null
              : categories.find((c) => c.folderName === effectiveCategoryFolder)?.slug ?? null
          }
          defaultCopyCustomCategoryName={isCreatingNewCategory ? effectiveCategoryFolder : null}
          defaultCopySeriesName={seriesName.trim() || null}
          isBusy={isBusy}
          errorMessage={errorMessage}
          onCancel={() => {
            setAssignmentOpen(false);
            setAssignmentInspection(null);
            setErrorMessage(null);
          }}
          onConfirmLink={async (items, shelfVal, shelfNameInput) => {
            await executeBatchLink(items, shelfVal, shelfNameInput);
          }}
          onConfirmCopy={async (items, shelfVal, shelfNameInput) => {
            await executeBatchCopy(
              items,
              shelfVal,
              shelfNameInput,
              "Selected folders"
            );
          }}
        />
      )}
    </>
  );
}
