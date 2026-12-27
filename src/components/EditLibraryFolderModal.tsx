import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Check, FolderPlus, Pencil, Trash2, X } from "lucide-react";
import {
  CATEGORY_ICON_OPTIONS,
  CategoryIcon,
} from "../lib/categoryIcons";
import { createCustomCategory, updateCategory } from "../lib/ipc";
import type { CategorySummary } from "../types/olive";

export interface EditLibraryFolderModalProps {
  open: boolean;
  mode: "create" | "edit";
  category: CategorySummary | null;
  onClose: () => void;
  onSaved: (category: CategorySummary) => void;
  onRequestDelete?: (category: CategorySummary) => void;
}

export function EditLibraryFolderModal({
  open,
  mode,
  category,
  onClose,
  onSaved,
  onRequestDelete,
}: EditLibraryFolderModalProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const titleId = useId();
  const [name, setName] = useState("");
  const [selectedIcon, setSelectedIcon] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (mode === "edit" && category) {
      setName(category.name);
      setSelectedIcon(category.icon ?? null);
    } else {
      setName("");
      setSelectedIcon("folder");
    }
    setErrorMsg(null);
    setSaving(false);
  }, [open, mode, category]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const clean = name.trim();
    if (!clean) {
      setErrorMsg("Please enter a folder name.");
      return;
    }

    setSaving(true);
    setErrorMsg(null);
    try {
      const saved =
        mode === "edit" && category
          ? await updateCategory(category.id, clean, selectedIcon)
          : await createCustomCategory(clean, selectedIcon);
      onSaved(saved);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  };

  const canDelete = mode === "edit" && category !== null && !category.isDefault;

  return (
    <dialog
      ref={dialogRef}
      className="olive-modal-dialog"
      style={{ width: "min(480px, calc(100vw - 32px))" }}
      aria-labelledby={titleId}
      onCancel={(e) => {
        if (saving) {
          e.preventDefault();
          return;
        }
        onClose();
      }}
      onClose={() => {
        if (open && !saving) onClose();
      }}
    >
      <header className="progress-modal-header">
        <div style={{ minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {mode === "edit" ? (
              <Pencil size={16} strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <FolderPlus size={16} strokeWidth={1.75} aria-hidden="true" />
            )}
            <h1 id={titleId} className="progress-modal-title">
              {mode === "edit" ? "Edit Library Folder" : "New Library Folder"}
            </h1>
          </div>
          <p className="progress-modal-subtitle">
            {mode === "edit"
              ? "Changing the name or icon only updates how it appears in Olive Reader. Your files stay safely where they are."
              : "Create a folder inside your library to organize books, manga, or documents."}
          </p>
        </div>

        <button
          type="button"
          className="btn btn-icon btn-ghost"
          aria-label="Close library folder dialog"
          disabled={saving}
          onClick={onClose}
        >
          <X size={16} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </header>

      <form onSubmit={(e) => void handleSubmit(e)}>
        <div className="progress-modal-body olive-scroll">
          {errorMsg && (
            <div
              role="alert"
              style={{
                padding: "9px 12px",
                border: "1px solid var(--border-strong)",
                backgroundColor: "var(--bg-page)",
                fontSize: 12,
                borderRadius: 0,
              }}
            >
              {errorMsg}
            </div>
          )}

          <div>
            <label
              className="control-label"
              htmlFor="library-folder-name-input"
              style={{ marginBottom: 6 }}
            >
              <span>Folder Name</span>
              {mode === "edit" && category?.isDefault && (
                <span>Default Folder</span>
              )}
            </label>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <div
                style={{
                  width: 34,
                  height: 34,
                  display: "grid",
                  placeItems: "center",
                  border: "1px solid var(--border-strong)",
                  backgroundColor: "var(--bg-page)",
                  color: "var(--ink-primary)",
                  flexShrink: 0,
                  borderRadius: 0,
                }}
              >
                <CategoryIcon
                  icon={selectedIcon}
                  kind={category?.kind}
                  size={16}
                />
              </div>
              <input
                id="library-folder-name-input"
                type="text"
                className="search-input"
                style={{ paddingLeft: 10, flex: 1 }}
                placeholder="e.g. Magazines, Essays, Artbooks"
                autoFocus
                disabled={saving}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
          </div>

          <div>
            <div className="control-label" style={{ marginBottom: 6 }}>
              <span>Icon</span>
              {mode === "edit" && selectedIcon !== null && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ height: 20, padding: "0 6px", fontSize: 11 }}
                  disabled={saving}
                  onClick={() => setSelectedIcon(null)}
                >
                  Use Default
                </button>
              )}
            </div>
            <div className="icon-picker-grid" role="group" aria-label="Choose folder icon">
              {CATEGORY_ICON_OPTIONS.map(({ id, label, Icon }) => {
                const isSelected = selectedIcon === id;
                return (
                  <button
                    key={id}
                    type="button"
                    className={`icon-picker-btn${isSelected ? " is-active" : ""}`}
                    aria-label={label}
                    aria-pressed={isSelected}
                    title={label}
                    disabled={saving}
                    onClick={() => setSelectedIcon(id)}
                  >
                    <Icon size={17} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <footer className="progress-modal-footer">
          <div>
            {canDelete && category && onRequestDelete && (
              <button
                type="button"
                className="btn"
                disabled={saving}
                onClick={() => {
                  onClose();
                  onRequestDelete(category);
                }}
              >
                <Trash2 size={13} strokeWidth={1.75} aria-hidden="true" />
                Delete Folder...
              </button>
            )}
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className="btn"
              disabled={saving}
              onClick={onClose}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={saving || !name.trim()}
            >
              <Check size={14} strokeWidth={1.75} aria-hidden="true" />
              {saving
                ? "Saving..."
                : mode === "edit"
                  ? "Save Changes"
                  : "Create Folder"}
            </button>
          </div>
        </footer>
      </form>
    </dialog>
  );
}
