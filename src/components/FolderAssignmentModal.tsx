import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  FolderPlus,
  Images,
  Link2,
  X,
} from "lucide-react";
import { formatFileSize } from "../lib/ipc";
import type {
  CategorySummary,
  CopyLibraryItemInput,
  DetectedFolderNode,
  LinkLibraryItemInput,
  SelectionInspectionResult,
  ShelfSummary,
} from "../types/olive";

const INHERIT_SENTINEL = "__olive_inherit_parent__";
const CREATE_OWN_SENTINEL = "__olive_create_own_name__";
const CREATE_CUSTOM_SENTINEL = "__olive_create_custom_category__";
const CREATE_NEW_SHELF_SENTINEL = "__olive_create_new_shelf__";

export interface FolderAssignmentModalProps {
  open: boolean;
  mode: "link" | "copy";
  inspection: SelectionInspectionResult;
  categories: CategorySummary[];
  shelves: ShelfSummary[];
  initialShelfValue: string;
  initialNewShelfName: string;
  defaultCopyCategorySlug?: string | null;
  defaultCopyCustomCategoryName?: string | null;
  defaultCopySeriesName?: string | null;
  isBusy: boolean;
  errorMessage: string | null;
  onCancel: () => void;
  onConfirmLink: (
    items: LinkLibraryItemInput[],
    shelfValue: string,
    newShelfName: string
  ) => Promise<void>;
  onConfirmCopy: (
    items: CopyLibraryItemInput[],
    shelfValue: string,
    newShelfName: string
  ) => Promise<void>;
}

interface RowTargetState {
  checked: boolean;
  target: string; // category slug | INHERIT_SENTINEL | CREATE_OWN_SENTINEL | CREATE_CUSTOM_SENTINEL
  customName: string;
}

export function FolderAssignmentModal({
  open,
  mode,
  inspection,
  categories,
  shelves,
  initialShelfValue,
  initialNewShelfName,
  defaultCopyCategorySlug,
  defaultCopyCustomCategoryName,
  defaultCopySeriesName,
  isBusy,
  errorMessage,
  onCancel,
  onConfirmLink,
  onConfirmCopy,
}: FolderAssignmentModalProps) {
  const defaultSlug = categories[0]?.slug ?? "books";

  const [keepAsOneRoot, setKeepAsOneRoot] = useState<boolean>(false);
  const [singleRootTarget, setSingleRootTarget] = useState<string>(defaultSlug);
  const [singleRootCustomName, setSingleRootCustomName] = useState<string>("");
  const [folderStates, setFolderStates] = useState<Record<string, RowTargetState>>({});
  const [fileStates, setFileStates] = useState<Record<string, RowTargetState>>({});
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set());
  const [shelfValue, setShelfValue] = useState<string>(initialShelfValue);
  const [newShelfName, setNewShelfName] = useState<string>(initialNewShelfName);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setKeepAsOneRoot(
      mode === "link" &&
        Boolean(inspection.singleRootFolder) &&
        inspection.folders.length === 0
    );
    setLocalError(null);
    setShelfValue(initialShelfValue);
    setNewShelfName(initialNewShelfName);
    setSingleRootTarget(
      inspection.singleRootFolder?.suggestedCategorySlug ?? defaultSlug
    );
    setSingleRootCustomName("");

    const nextFolders: Record<string, RowTargetState> = {};
    for (const node of inspection.folders) {
      nextFolders[node.path] = {
        checked: true,
        target:
          node.depth === 0
            ? node.suggestedCategorySlug ?? defaultSlug
            : INHERIT_SENTINEL,
        customName: "",
      };
    }
    setFolderStates(nextFolders);

    const nextFiles: Record<string, RowTargetState> = {};
    for (const f of inspection.standaloneFiles) {
      nextFiles[f.path] = {
        checked: true,
        target: f.suggestedCategorySlug ?? defaultSlug,
        customName: "",
      };
    }
    setFileStates(nextFiles);
    setExpandedFolders(new Set());
  }, [open, mode, inspection, defaultSlug, initialShelfValue, initialNewShelfName]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isBusy) {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, isBusy, onCancel]);

  const childrenMap = useMemo(() => {
    const map = new Map<string, DetectedFolderNode[]>();
    for (const node of inspection.folders) {
      if (node.parentPath) {
        const list = map.get(node.parentPath) ?? [];
        list.push(node);
        map.set(node.parentPath, list);
      }
    }
    return map;
  }, [inspection.folders]);

  const folderByPath = useMemo(
    () => new Map(inspection.folders.map((f) => [f.path, f])),
    [inspection.folders]
  );

  const categoryMatchesName = (name: string): CategorySummary | undefined => {
    const lower = name.trim().toLowerCase();
    return categories.find(
      (c) =>
        c.name.toLowerCase() === lower ||
        c.folderName.toLowerCase() === lower ||
        c.slug.toLowerCase() === lower
    );
  };

  if (!open) return null;

  const updateFolderState = (
    path: string,
    patch: Partial<RowTargetState>
  ) => {
    setFolderStates((prev) => {
      const next: Record<string, RowTargetState> = {
        ...prev,
        [path]: {
          ...(prev[path] ?? { checked: true, target: defaultSlug, customName: "" }),
          ...patch,
        },
      };
      if (typeof patch.checked === "boolean") {
        const cascade = (parentPath: string, checkedVal: boolean) => {
          for (const kid of childrenMap.get(parentPath) ?? []) {
            next[kid.path] = {
              ...(next[kid.path] ?? {
                checked: checkedVal,
                target: INHERIT_SENTINEL,
                customName: "",
              }),
              checked: checkedVal,
            };
            cascade(kid.path, checkedVal);
          }
        };
        cascade(path, patch.checked);
      }
      return next;
    });
  };

  const updateFileState = (path: string, patch: Partial<RowTargetState>) => {
    setFileStates((prev) => ({
      ...prev,
      [path]: {
        ...(prev[path] ?? { checked: true, target: defaultSlug, customName: "" }),
        ...patch,
      },
    }));
  };

  const toggleExpand = (path: string) => {
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const handleSetAllTopLevel = (slug: string) => {
    if (!slug) return;
    setFolderStates((prev) => {
      const next = { ...prev };
      for (const node of inspection.folders) {
        if (node.depth === 0) {
          next[node.path] = {
            ...(next[node.path] ?? { checked: true, target: slug, customName: "" }),
            target: slug,
            customName: "",
          };
        }
      }
      return next;
    });
    setFileStates((prev) => {
      const next = { ...prev };
      for (const f of inspection.standaloneFiles) {
        next[f.path] = {
          ...(next[f.path] ?? { checked: true, target: slug, customName: "" }),
          target: slug,
          customName: "",
        };
      }
      return next;
    });
  };

  const handleCreateNewForEachTopLevel = () => {
    setFolderStates((prev) => {
      const next = { ...prev };
      for (const node of inspection.folders) {
        if (node.depth === 0) {
          const existing = categoryMatchesName(node.name);
          next[node.path] = {
            ...(next[node.path] ?? {
              checked: true,
              target: defaultSlug,
              customName: "",
            }),
            target: existing ? existing.slug : CREATE_OWN_SENTINEL,
            customName: "",
          };
        }
      }
      return next;
    });
  };

  const resolveCategorySpec = (
    target: string,
    customName: string,
    ownName: string,
    labelForError: string
  ): { categorySlug: string | null; createCategoryName: string | null } => {
    if (target === CREATE_OWN_SENTINEL) {
      return { categorySlug: null, createCategoryName: ownName };
    }
    if (target === CREATE_CUSTOM_SENTINEL) {
      const clean = customName.trim();
      if (!clean) {
        throw new Error(`Please enter a new library folder name for "${labelForError}".`);
      }
      return { categorySlug: null, createCategoryName: clean };
    }
    return { categorySlug: target, createCategoryName: null };
  };

  const hasUncheckedDescendant = (nodePath: string): boolean => {
    const kids = childrenMap.get(nodePath) ?? [];
    for (const kid of kids) {
      const st = folderStates[kid.path];
      if (!st?.checked) return true;
      if (hasUncheckedDescendant(kid.path)) return true;
    }
    return false;
  };

  const handleSubmit = async () => {
    setLocalError(null);

    try {
      if (shelfValue === CREATE_NEW_SHELF_SENTINEL && !newShelfName.trim()) {
        setLocalError("Please enter a name for the new custom shelf.");
        return;
      }

      if (keepAsOneRoot && inspection.singleRootFolder) {
        const root = inspection.singleRootFolder;
        const spec = resolveCategorySpec(
          singleRootTarget,
          singleRootCustomName,
          root.name,
          root.name
        );
        if (mode === "link") {
          await onConfirmLink(
            [
              {
                path: root.path,
                mode: "category",
                categorySlug: spec.categorySlug,
                createCategoryName: spec.createCategoryName,
                label: root.name,
              },
            ],
            shelfValue,
            newShelfName
          );
        } else {
          await onConfirmCopy(
            [
              {
                path: root.path,
                categorySlug: spec.categorySlug,
                createCategoryName: spec.createCategoryName,
              },
            ],
            shelfValue,
            newShelfName
          );
        }
        return;
      }

      if (mode === "link") {
        const items: LinkLibraryItemInput[] = [];

        const emitFolder = (
          node: DetectedFolderNode,
          inheritedSpec: { categorySlug: string | null; createCategoryName: string | null },
          parentWasLinked: boolean
        ) => {
          const st = folderStates[node.path];
          if (!st?.checked) return;

          const effectiveSpec =
            st.target === INHERIT_SENTINEL
              ? inheritedSpec
              : resolveCategorySpec(st.target, st.customName, node.name, node.name);

          const isSeparateSource =
            !parentWasLinked || node.depth === 0 || st.target !== INHERIT_SENTINEL;
          const anyUncheckedBelow = hasUncheckedDescendant(node.path);

          if (!anyUncheckedBelow) {
            if (isSeparateSource) {
              items.push({
                path: node.path,
                mode: "category",
                categorySlug: effectiveSpec.categorySlug,
                createCategoryName: effectiveSpec.createCategoryName,
                label: node.name,
              });
            }
            // Still recurse so any nested child explicitly split to its own category is emitted.
            // The scanner automatically prunes those more-specific sources from the parent.
            for (const kid of childrenMap.get(node.path) ?? []) {
              emitFolder(kid, effectiveSpec, true);
            }
          } else {
            // Some descendant is unchecked: never link this folder wholesale,
            // otherwise the scanner would include unchecked subfolders.
            for (const f of node.directFiles) {
              items.push({
                path: f.path,
                mode: f.isImageFolder ? "category" : "file",
                categorySlug: effectiveSpec.categorySlug,
                createCategoryName: effectiveSpec.createCategoryName,
                label: f.name,
              });
            }
            for (const kid of childrenMap.get(node.path) ?? []) {
              emitFolder(kid, effectiveSpec, false);
            }
          }
        };

        for (const node of inspection.folders) {
          if (node.depth === 0) {
            emitFolder(
              node,
              { categorySlug: defaultSlug, createCategoryName: null },
              false
            );
          }
        }

        for (const f of inspection.standaloneFiles) {
          const st = fileStates[f.path];
          if (!st?.checked) continue;
          const spec = resolveCategorySpec(st.target, st.customName, f.name, f.name);
          items.push({
            path: f.path,
            mode: f.isImageFolder ? "category" : "file",
            categorySlug: spec.categorySlug,
            createCategoryName: spec.createCategoryName,
            label: f.name,
          });
        }

        if (items.length === 0) {
          setLocalError("Select at least one folder or file to link.");
          return;
        }

        await onConfirmLink(items, shelfValue, newShelfName);
      } else {
        const items: CopyLibraryItemInput[] = [];

        const hasSplitOrUncheckedDescendant = (folderPath: string): boolean => {
          const kids = childrenMap.get(folderPath) ?? [];
          for (const k of kids) {
            const ks = folderStates[k.path];
            if (!ks?.checked || ks.target !== INHERIT_SENTINEL) {
              return true;
            }
            if (hasSplitOrUncheckedDescendant(k.path)) {
              return true;
            }
          }
          return false;
        };

        const emitCopyFolder = (
          node: DetectedFolderNode,
          inheritedSpec: { categorySlug: string | null; createCategoryName: string | null }
        ) => {
          const st = folderStates[node.path];
          if (!st?.checked) return;

          const effectiveSpec =
            st.target === INHERIT_SENTINEL
              ? inheritedSpec
              : resolveCategorySpec(st.target, st.customName, node.name, node.name);

          const kids = childrenMap.get(node.path) ?? [];
          const hasSplitOrUncheckedChild = hasSplitOrUncheckedDescendant(node.path);

          if (!hasSplitOrUncheckedChild) {
            items.push({
              path: node.path,
              categorySlug: effectiveSpec.categorySlug,
              createCategoryName: effectiveSpec.createCategoryName,
              seriesName: node.depth > 0 ? node.name : defaultCopySeriesName?.trim() || null,
            });
          } else {
            for (const f of node.directFiles) {
              items.push({
                path: f.path,
                categorySlug: effectiveSpec.categorySlug,
                createCategoryName: effectiveSpec.createCategoryName,
                seriesName: node.depth > 0 ? node.name : defaultCopySeriesName?.trim() || null,
              });
            }
            for (const kid of kids) {
              emitCopyFolder(kid, effectiveSpec);
            }
          }
        };

        const copyDefaultSpec =
          defaultCopyCustomCategoryName?.trim()
            ? { categorySlug: null, createCategoryName: defaultCopyCustomCategoryName.trim() }
            : { categorySlug: defaultCopyCategorySlug ?? defaultSlug, createCategoryName: null };

        for (const node of inspection.folders) {
          if (node.depth === 0) {
            emitCopyFolder(node, copyDefaultSpec);
          }
        }

        for (const f of inspection.standaloneFiles) {
          const st = fileStates[f.path];
          if (!st?.checked) continue;
          const spec = resolveCategorySpec(st.target, st.customName, f.name, f.name);
          items.push({
            path: f.path,
            categorySlug: spec.categorySlug,
            createCategoryName: spec.createCategoryName,
            seriesName: defaultCopySeriesName?.trim() || null,
          });
        }

        if (items.length === 0) {
          setLocalError("Select at least one folder or file to import.");
          return;
        }

        await onConfirmCopy(items, shelfValue, newShelfName);
      }
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const displayError = localError ?? errorMessage;

  const isEffectivelyChecked = (folderPath: string): boolean => {
    let cur: DetectedFolderNode | undefined = folderByPath.get(folderPath);
    while (cur) {
      if (!folderStates[cur.path]?.checked) return false;
      cur = cur.parentPath ? folderByPath.get(cur.parentPath) : undefined;
    }
    return true;
  };

  const checkedFolderCount = inspection.folders.filter((f) =>
    isEffectivelyChecked(f.path)
  ).length;
  const checkedFileCount = inspection.standaloneFiles.filter(
    (f) => fileStates[f.path]?.checked
  ).length;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Assign folders to library folders"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isBusy) onCancel();
      }}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 65,
        display: "grid",
        placeItems: "center",
        padding: 20,
        backgroundColor: "var(--bg-backdrop)",
        borderRadius: 0,
      }}
    >
      <div
        style={{
          width: "min(760px, 100%)",
          maxHeight: "calc(100dvh - 40px)",
          display: "flex",
          flexDirection: "column",
          backgroundColor: "var(--bg-surface)",
          border: "1px solid var(--border-strong)",
          boxShadow: "0 20px 52px rgba(0, 0, 0, 0.36)",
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
            <FolderPlus size={16} strokeWidth={1.75} aria-hidden="true" />
            <h2 className="drawer-title">Assign to Library Folders</h2>
          </div>
          <button
            type="button"
            className="btn btn-icon btn-ghost"
            onClick={onCancel}
            disabled={isBusy}
            aria-label="Cancel folder assignment"
          >
            <X size={16} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </header>

        {/* Single-root toggle bar */}
        {inspection.singleRootFolder && (
          <div
            className="segmented"
            role="tablist"
            aria-label="Assignment mode"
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
              aria-selected={!keepAsOneRoot}
              className={`btn ${!keepAsOneRoot ? "btn-active" : "btn-ghost"}`}
              style={{ flex: 1, height: 36, border: 0 }}
              onClick={() => setKeepAsOneRoot(false)}
              disabled={isBusy}
            >
              Assign Each Folder &amp; File Separately
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={keepAsOneRoot}
              className={`btn ${keepAsOneRoot ? "btn-active" : "btn-ghost"}`}
              style={{ flex: 1, height: 36, border: 0 }}
              onClick={() => setKeepAsOneRoot(true)}
              disabled={isBusy}
            >
              Keep "{inspection.singleRootFolder.name}" in One Library Folder
            </button>
          </div>
        )}

        {/* Body */}
        <div className="drawer-body olive-scroll">
          <p className="desk-meta" style={{ marginTop: 0, marginBottom: 12 }}>
            {keepAsOneRoot && inspection.singleRootFolder && mode === "link"
              ? inspection.folders.length === 0
                ? `Linking keeps all files inside grouped under "${inspection.singleRootFolder.name}" as a series (unless it matches the library folder name) and picks up new files on rescan.`
                : `Linking keeps the whole folder in one library folder and turns subfolders inside into series automatically.`
              : `Multiple items were detected (${inspection.totalViewableFiles} viewable ${
                  inspection.totalViewableFiles === 1 ? "file" : "files"
                } total). Choose which library folder each item belongs in. Each linked folder becomes a series automatically, and nested folders stay inside their parent as series.`}
          </p>

          {keepAsOneRoot && inspection.singleRootFolder ? (
            <div className="control-group">
              <div className="control-label">
                Target Library Folder for "{inspection.singleRootFolder.name}"
              </div>
              <select
                className="select-field"
                style={{ width: "100%", marginBottom: 8 }}
                value={singleRootTarget}
                onChange={(e) => setSingleRootTarget(e.target.value)}
                disabled={isBusy}
              >
                {categories.map((cat) => (
                  <option key={cat.id} value={cat.slug}>
                    {cat.name}
                  </option>
                ))}
                {!categoryMatchesName(inspection.singleRootFolder.name) && (
                  <option value={CREATE_OWN_SENTINEL}>
                    + Create "{inspection.singleRootFolder.name}"
                  </option>
                )}
                <option value={CREATE_CUSTOM_SENTINEL}>
                  + Create Custom Folder...
                </option>
              </select>
              {singleRootTarget === CREATE_CUSTOM_SENTINEL && (
                <input
                  type="text"
                  className="search-input"
                  style={{ paddingLeft: 10 }}
                  placeholder="New library folder name"
                  value={singleRootCustomName}
                  onChange={(e) => setSingleRootCustomName(e.target.value)}
                  disabled={isBusy}
                />
              )}
            </div>
          ) : (
            <>
              {/* Bulk Toolbar */}
              {(inspection.folders.length > 0 ||
                inspection.standaloneFiles.length > 0) && (
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    marginBottom: 12,
                    flexWrap: "wrap",
                  }}
                >
                  <select
                    className="select-field"
                    style={{ height: 30, fontSize: 12 }}
                    defaultValue=""
                    onChange={(e) => {
                      handleSetAllTopLevel(e.target.value);
                      e.target.value = "";
                    }}
                    disabled={isBusy}
                    aria-label="Set all items to a library folder"
                  >
                    <option value="" disabled>
                      Set all to...
                    </option>
                    {categories.map((cat) => (
                      <option key={cat.id} value={cat.slug}>
                        {cat.name}
                      </option>
                    ))}
                  </select>
                  {inspection.folders.length > 0 && (
                    <button
                      type="button"
                      className="btn"
                      style={{ height: 30, fontSize: 12 }}
                      onClick={handleCreateNewForEachTopLevel}
                      disabled={isBusy}
                    >
                      <FolderPlus size={13} strokeWidth={1.75} aria-hidden="true" />
                      Create new folder for each
                    </button>
                  )}
                </div>
              )}

              {/* Indented Folder Tree */}
              {inspection.folders.length > 0 && (
                <div
                  style={{
                    border: "1px solid var(--border-subtle)",
                    backgroundColor: "var(--bg-page)",
                    marginBottom: 14,
                  }}
                >
                  {inspection.folders.map((node) => {
                    const st = folderStates[node.path] ?? {
                      checked: true,
                      target: node.depth === 0 ? defaultSlug : INHERIT_SENTINEL,
                      customName: "",
                    };
                    const isExpanded = expandedFolders.has(node.path);
                    const hasMatchingCategory = Boolean(
                      categoryMatchesName(node.name)
                    );

                    return (
                      <div
                        key={node.path}
                        style={{
                          borderBottom: "1px solid var(--border-subtle)",
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                            padding: "8px 10px",
                            paddingLeft: 10 + node.depth * 22,
                            opacity: st.checked ? 1 : 0.55,
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={st.checked}
                            onChange={(e) =>
                              updateFolderState(node.path, {
                                checked: e.target.checked,
                              })
                            }
                            aria-label={`Include folder ${node.name}`}
                            disabled={isBusy}
                          />

                          {node.directFiles.length > 0 ? (
                            <button
                              type="button"
                              className="btn btn-icon btn-ghost"
                              style={{ width: 22, height: 22 }}
                              onClick={() => toggleExpand(node.path)}
                              aria-label={
                                isExpanded
                                  ? `Collapse files in ${node.name}`
                                  : `Expand files in ${node.name}`
                              }
                            >
                              {isExpanded ? (
                                <ChevronDown size={13} strokeWidth={1.75} aria-hidden="true" />
                              ) : (
                                <ChevronRight size={13} strokeWidth={1.75} aria-hidden="true" />
                              )}
                            </button>
                          ) : (
                            <span style={{ width: 22, flexShrink: 0 }} />
                          )}

                          {node.isImageFolder ? (
                            <Images
                              size={14}
                              strokeWidth={1.75}
                              style={{ color: "var(--accent)", flexShrink: 0 }}
                              aria-hidden="true"
                            />
                          ) : (
                            <Folder
                              size={14}
                              strokeWidth={1.75}
                              style={{ color: "var(--accent)", flexShrink: 0 }}
                              aria-hidden="true"
                            />
                          )}

                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div
                              style={{
                                fontSize: 13,
                                fontWeight: node.depth === 0 ? 600 : 500,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                              title={node.path}
                            >
                              {node.name}
                            </div>
                            <div className="desk-meta" style={{ fontSize: 11 }}>
                              {node.totalFileCount} viewable{" "}
                              {node.totalFileCount === 1 ? "file" : "files"}
                              {node.hasChildFolders ? " (incl. subfolders)" : ""}
                            </div>
                          </div>

                          <select
                            className="select-field"
                            style={{ width: 220, height: 30, fontSize: 12 }}
                            value={st.target}
                            onChange={(e) =>
                              updateFolderState(node.path, {
                                target: e.target.value,
                              })
                            }
                            disabled={isBusy || !st.checked}
                            aria-label={`Target library folder for ${node.name}`}
                          >
                            {node.depth > 0 && (
                              <option value={INHERIT_SENTINEL}>
                                Keep inside parent (as series)
                              </option>
                            )}
                            {categories.map((cat) => (
                              <option key={cat.id} value={cat.slug}>
                                {cat.name}
                              </option>
                            ))}
                            {!hasMatchingCategory && (
                              <option value={CREATE_OWN_SENTINEL}>
                                + Create "{node.name}"
                              </option>
                            )}
                            <option value={CREATE_CUSTOM_SENTINEL}>
                              + Create Custom Folder...
                            </option>
                          </select>
                        </div>

                        {st.checked && st.target === CREATE_CUSTOM_SENTINEL && (
                          <div
                            style={{
                              padding: "0 10px 8px",
                              paddingLeft: 40 + node.depth * 22,
                            }}
                          >
                            <input
                              type="text"
                              className="search-input"
                              style={{ paddingLeft: 10, height: 30, fontSize: 12 }}
                              placeholder={`New library folder name for ${node.name}`}
                              value={st.customName}
                              onChange={(e) =>
                                updateFolderState(node.path, {
                                  customName: e.target.value,
                                })
                              }
                              disabled={isBusy}
                            />
                          </div>
                        )}

                        {isExpanded && node.directFiles.length > 0 && (
                          <div
                            style={{
                              backgroundColor: "var(--bg-surface)",
                              borderTop: "1px solid var(--border-subtle)",
                              padding: "4px 10px 6px",
                              paddingLeft: 44 + node.depth * 22,
                            }}
                          >
                            {node.directFiles.map((f) => (
                              <div
                                key={f.path}
                                style={{
                                  display: "flex",
                                  alignItems: "center",
                                  justifyContent: "space-between",
                                  gap: 8,
                                  padding: "3px 0",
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
                                  <FileText
                                    size={12}
                                    strokeWidth={1.75}
                                    style={{ color: "var(--ink-secondary)", flexShrink: 0 }}
                                    aria-hidden="true"
                                  />
                                  <span
                                    style={{
                                      overflow: "hidden",
                                      textOverflow: "ellipsis",
                                      whiteSpace: "nowrap",
                                    }}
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
                    );
                  })}
                </div>
              )}

              {/* Individual Files */}
              {inspection.standaloneFiles.length > 0 && (
                <div className="control-group" style={{ marginBottom: 14 }}>
                  <div className="control-label">
                    Individual Files ({inspection.standaloneFiles.length})
                  </div>
                  <div
                    style={{
                      border: "1px solid var(--border-subtle)",
                      backgroundColor: "var(--bg-page)",
                    }}
                  >
                    {inspection.standaloneFiles.map((f) => {
                      const st = fileStates[f.path] ?? {
                        checked: true,
                        target: f.suggestedCategorySlug ?? defaultSlug,
                        customName: "",
                      };
                      return (
                        <div
                          key={f.path}
                          style={{
                            borderBottom: "1px solid var(--border-subtle)",
                          }}
                        >
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: 8,
                              padding: "8px 10px",
                              opacity: st.checked ? 1 : 0.55,
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={st.checked}
                              onChange={(e) =>
                                updateFileState(f.path, {
                                  checked: e.target.checked,
                                })
                              }
                              aria-label={`Include file ${f.name}`}
                              disabled={isBusy}
                            />
                            <FileText
                              size={14}
                              strokeWidth={1.75}
                              style={{ color: "var(--ink-secondary)", flexShrink: 0 }}
                              aria-hidden="true"
                            />
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div
                                style={{
                                  fontSize: 13,
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                                title={f.path}
                              >
                                {f.name}
                              </div>
                              <div className="desk-meta" style={{ fontSize: 11 }}>
                                {f.format.toUpperCase()} · {formatFileSize(f.fileSize)}
                              </div>
                            </div>
                            <select
                              className="select-field"
                              style={{ width: 220, height: 30, fontSize: 12 }}
                              value={st.target}
                              onChange={(e) =>
                                updateFileState(f.path, {
                                  target: e.target.value,
                                })
                              }
                              disabled={isBusy || !st.checked}
                              aria-label={`Target library folder for ${f.name}`}
                            >
                              {categories.map((cat) => (
                                <option key={cat.id} value={cat.slug}>
                                  {cat.name}
                                </option>
                              ))}
                              <option value={CREATE_CUSTOM_SENTINEL}>
                                + Create Custom Folder...
                              </option>
                            </select>
                          </div>

                          {st.checked && st.target === CREATE_CUSTOM_SENTINEL && (
                            <div style={{ padding: "0 10px 8px 34px" }}>
                              <input
                                type="text"
                                className="search-input"
                                style={{ paddingLeft: 10, height: 30, fontSize: 12 }}
                                placeholder={`New library folder name for ${f.name}`}
                                value={st.customName}
                                onChange={(e) =>
                                  updateFileState(f.path, {
                                    customName: e.target.value,
                                  })
                                }
                                disabled={isBusy}
                              />
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          )}

          {/* Optional Custom Shelf */}
          <div className="control-group" style={{ marginBottom: 8 }}>
            <div className="control-label">
              Also Add to Custom Shelf (optional)
            </div>
            <select
              className="select-field"
              style={{ width: "100%", marginBottom: 8 }}
              aria-label="Optional custom shelf"
              value={shelfValue}
              onChange={(e) => setShelfValue(e.target.value)}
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
            {shelfValue === CREATE_NEW_SHELF_SENTINEL && (
              <input
                type="text"
                className="search-input"
                style={{ paddingLeft: 10 }}
                placeholder="New custom shelf name (e.g. Favorites)"
                value={newShelfName}
                onChange={(e) => setNewShelfName(e.target.value)}
                disabled={isBusy}
              />
            )}
          </div>

          {displayError && (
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
              }}
            >
              <AlertTriangle size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>{displayError}</span>
            </div>
          )}
        </div>

        {/* Footer */}
        <footer
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            padding: "12px 18px",
            borderTop: "1px solid var(--border-subtle)",
            flexShrink: 0,
          }}
        >
          <span className="desk-meta">
            {keepAsOneRoot && inspection.singleRootFolder
              ? `1 folder (${inspection.singleRootFolder.totalFileCount} viewable files)`
              : `${checkedFolderCount} folder${checkedFolderCount === 1 ? "" : "s"}, ${checkedFileCount} file${checkedFileCount === 1 ? "" : "s"} selected`}
          </span>

          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className="btn"
              onClick={onCancel}
              disabled={isBusy}
            >
              Back
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handleSubmit()}
              disabled={isBusy}
            >
              {mode === "link" ? (
                <Link2 size={14} strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <FolderPlus size={14} strokeWidth={1.75} aria-hidden="true" />
              )}
              {isBusy
                ? mode === "link"
                  ? "Linking & Scanning..."
                  : "Importing..."
                : mode === "link"
                  ? "Link & Scan"
                  : "Copy & Import"}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
