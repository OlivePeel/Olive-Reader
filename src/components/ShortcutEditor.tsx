import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Keyboard, RotateCcw, X } from "lucide-react";
import {
  MOUSE_BACK_BUTTON,
  MOUSE_FORWARD_BUTTON,
  formatMouseShortcutEvent,
  formatShortcutEvent,
  formatShortcutLabel,
  getShortcutBinding,
} from "../lib/ipc";
import { DEFAULT_SETTINGS } from "../types/olive";

export interface ShortcutEditorProps {
  shortcuts: Record<string, string>;
  onChange: (nextShortcuts: Record<string, string>) => void;
}

interface ShortcutDescriptor {
  action: string;
  secondaryAction?: string;
  label: string;
  hint: string;
}

const KNOWN_SHORTCUTS: ReadonlyArray<ShortcutDescriptor> = [
  {
    action: "openSearch",
    label: "Search",
    hint: "Focus library or in-book search",
  },
  {
    action: "openSettings",
    label: "Settings",
    hint: "Toggle the settings drawer",
  },
  {
    action: "nextPage",
    secondaryAction: "nextPageSecondary",
    label: "Next Page",
    hint: "Advance page or spread",
  },
  {
    action: "prevPage",
    secondaryAction: "prevPageSecondary",
    label: "Previous Page",
    hint: "Return to previous page or spread",
  },
  {
    action: "toggleToc",
    label: "Table of Contents",
    hint: "Open or close chapter outline",
  },
  {
    action: "toggleAppearance",
    label: "Appearance",
    hint: "Open or close typography controls",
  },
  {
    action: "toggleZenRail",
    label: "Zen Side-Rail",
    hint: "Auto-hide or pin the left rail",
  },
  {
    action: "backToLibrary",
    label: "Back to Library",
    hint: "Dismiss drawer or return to Front Menu",
  },
];

function normalizeCombo(combo: string): string {
  return combo.trim().toLowerCase();
}

function humanizeActionName(action: string): string {
  return action
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/^./, (c) => c.toUpperCase());
}

export function ShortcutEditor({ shortcuts, onChange }: ShortcutEditorProps) {
  const [recordingAction, setRecordingAction] = useState<string | null>(null);

  const descriptors = useMemo(() => {
    const knownKeys = new Set<string>();
    for (const d of KNOWN_SHORTCUTS) {
      knownKeys.add(d.action);
      if (d.secondaryAction) knownKeys.add(d.secondaryAction);
    }
    const extras: ShortcutDescriptor[] = Object.keys(shortcuts)
      .filter((k) => !knownKeys.has(k))
      .sort()
      .map((action) => ({
        action,
        label: humanizeActionName(action),
        hint: "Custom binding",
      }));
    return [...KNOWN_SHORTCUTS, ...extras];
  }, [shortcuts]);

  const effectiveMap = useMemo(() => {
    const allKeys = new Set<string>([
      ...Object.keys(DEFAULT_SETTINGS.shortcuts),
      ...Object.keys(shortcuts),
    ]);
    const merged: Record<string, string> = {};
    for (const key of allKeys) {
      merged[key] = getShortcutBinding(
        shortcuts,
        key,
        DEFAULT_SETTINGS.shortcuts[key] ?? ""
      );
    }
    return merged;
  }, [shortcuts]);

  const allBindingEntries = useMemo(() => {
    const entries: Array<{ key: string; label: string }> = [];
    for (const desc of descriptors) {
      entries.push({ key: desc.action, label: desc.label });
      if (desc.secondaryAction) {
        entries.push({
          key: desc.secondaryAction,
          label: `${desc.label} (Secondary)`,
        });
      }
    }
    return entries;
  }, [descriptors]);

  const duplicateMap = useMemo(() => {
    const groups = new Map<string, string[]>();
    for (const entry of allBindingEntries) {
      const value = effectiveMap[entry.key] ?? "";
      const norm = normalizeCombo(value);
      if (!norm) continue;
      const list = groups.get(norm) ?? [];
      list.push(entry.key);
      groups.set(norm, list);
    }

    const conflicts = new Map<string, string[]>();
    for (const [norm, actions] of groups.entries()) {
      if (actions.length > 1) {
        conflicts.set(norm, actions);
      }
    }
    return conflicts;
  }, [allBindingEntries, effectiveMap]);

  useEffect(() => {
    if (!recordingAction) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();

      const combo = formatShortcutEvent(event);
      if (!combo) return;

      onChange({
        ...effectiveMap,
        [recordingAction]: combo,
      });
      setRecordingAction(null);
    };

    const handleMouseDown = (event: MouseEvent) => {
      const combo = formatMouseShortcutEvent(event);
      if (!combo) return;

      event.preventDefault();
      event.stopPropagation();

      onChange({
        ...effectiveMap,
        [recordingAction]: combo,
      });
      setRecordingAction(null);
    };

    const suppressSideButton = (event: MouseEvent) => {
      if (
        event.button === MOUSE_BACK_BUTTON ||
        event.button === MOUSE_FORWARD_BUTTON
      ) {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("mousedown", handleMouseDown, true);
    window.addEventListener("mouseup", suppressSideButton, true);
    window.addEventListener("auxclick", suppressSideButton, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("mousedown", handleMouseDown, true);
      window.removeEventListener("mouseup", suppressSideButton, true);
      window.removeEventListener("auxclick", suppressSideButton, true);
    };
  }, [recordingAction, effectiveMap, onChange]);

  const handleResetDefaults = () => {
    setRecordingAction(null);
    onChange({ ...DEFAULT_SETTINGS.shortcuts });
  };

  const handleClearBinding = (actionKey: string) => {
    setRecordingAction((prev) => (prev === actionKey ? null : prev));
    onChange({
      ...effectiveMap,
      [actionKey]: "",
    });
  };

  const labelByAction = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of allBindingEntries) {
      map.set(entry.key, entry.label);
    }
    return map;
  }, [allBindingEntries]);

  const hasDuplicates = duplicateMap.size > 0;

  const renderSlotControls = (
    actionKey: string,
    ariaLabel: string,
    allowClear: boolean
  ) => {
    const currentCombo = effectiveMap[actionKey] ?? "";
    const isRecording = recordingAction === actionKey;
    const isConflicting =
      currentCombo.trim().length > 0 &&
      duplicateMap.has(normalizeCombo(currentCombo));

    return (
      <div
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          flexShrink: 0,
        }}
      >
        <kbd
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            minWidth: 96,
            justifyContent: "center",
            height: 28,
            padding: "0 8px",
            border: isConflicting
              ? "1px solid var(--border-strong)"
              : "1px solid var(--border-subtle)",
            backgroundColor: "var(--bg-surface)",
            fontFamily:
              "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
            fontSize: 11,
            fontWeight: 600,
            color: currentCombo || isRecording ? "var(--ink-primary)" : "var(--ink-secondary)",
            borderRadius: 0,
          }}
        >
          {isConflicting && (
            <AlertTriangle size={11} strokeWidth={2} aria-hidden="true" />
          )}
          {isRecording
            ? "Press key or mouse..."
            : currentCombo
              ? formatShortcutLabel(currentCombo)
              : "Unbound"}
        </kbd>

        {isRecording ? (
          <button
            type="button"
            className="btn"
            style={{ height: 28, padding: "0 8px", fontSize: 11 }}
            onClick={() => setRecordingAction(null)}
          >
            Cancel
          </button>
        ) : (
          <button
            type="button"
            className="btn"
            style={{ height: 28, padding: "0 8px", fontSize: 11 }}
            aria-label={ariaLabel}
            onClick={() => setRecordingAction(actionKey)}
          >
            <Keyboard size={12} strokeWidth={1.75} aria-hidden="true" />
            Record
          </button>
        )}

        {allowClear && !isRecording && currentCombo.trim().length > 0 && (
          <button
            type="button"
            className="btn btn-icon"
            style={{ width: 28, height: 28, padding: 0 }}
            title={`Clear secondary shortcut`}
            aria-label={`Clear secondary shortcut for ${ariaLabel.replace(/^Record (secondary )?shortcut for /, "")}`}
            onClick={() => handleClearBinding(actionKey)}
          >
            <X size={12} strokeWidth={1.75} aria-hidden="true" />
          </button>
        )}
      </div>
    );
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10, borderRadius: 0 }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <div className="control-label" style={{ marginBottom: 0 }}>
          Keyboard & Mouse Shortcuts
        </div>
        <button
          type="button"
          className="btn"
          style={{ height: 28, padding: "0 10px", fontSize: 12 }}
          onClick={handleResetDefaults}
        >
          <RotateCcw size={12} strokeWidth={1.75} aria-hidden="true" />
          Reset Defaults
        </button>
      </div>

      <p className="desk-meta" style={{ margin: 0 }}>
        Click Record and press a keyboard shortcut or a mouse Back/Forward button.
      </p>

      {hasDuplicates && (
        <div
          role="alert"
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: 8,
            padding: "9px 11px",
            border: "1px solid var(--border-strong)",
            backgroundColor: "var(--accent-soft)",
            fontSize: 12,
            color: "var(--ink-primary)",
            borderRadius: 0,
          }}
        >
          <AlertTriangle
            size={14}
            strokeWidth={1.75}
            style={{ flexShrink: 0, marginTop: 2 }}
            aria-hidden="true"
          />
          <div>
            <strong>Duplicate shortcut detected:</strong>{" "}
            {Array.from(duplicateMap.values())
              .map((actions) => {
                const combo = formatShortcutLabel(effectiveMap[actions[0]] ?? "");
                const names = actions
                  .map((a) => labelByAction.get(a) ?? a)
                  .join(" & ");
                return `${combo} (${names})`;
              })
              .join("; ")}
          </div>
        </div>
      )}

      <div
        style={{
          display: "flex",
          flexDirection: "column",
          border: "1px solid var(--border-subtle)",
          backgroundColor: "var(--bg-page)",
          borderRadius: 0,
        }}
      >
        {descriptors.map((desc, idx) => {
          const primaryCombo = effectiveMap[desc.action] ?? "";
          const secondaryCombo = desc.secondaryAction
            ? effectiveMap[desc.secondaryAction] ?? ""
            : "";
          const isRecordingRow =
            recordingAction === desc.action ||
            (desc.secondaryAction != null &&
              recordingAction === desc.secondaryAction);
          const isConflictingRow =
            (primaryCombo.trim().length > 0 &&
              duplicateMap.has(normalizeCombo(primaryCombo))) ||
            (desc.secondaryAction != null &&
              secondaryCombo.trim().length > 0 &&
              duplicateMap.has(normalizeCombo(secondaryCombo)));

          const borderBottom =
            idx < descriptors.length - 1
              ? "1px solid var(--border-subtle)"
              : "none";

          if (desc.secondaryAction) {
            return (
              <div
                key={desc.action}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                  padding: "10px 11px",
                  borderBottom,
                  backgroundColor: isRecordingRow
                    ? "var(--accent-soft)"
                    : isConflictingRow
                      ? "var(--bg-active)"
                      : "transparent",
                  borderRadius: 0,
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div
                    style={{
                      fontSize: 13,
                      fontWeight: 600,
                      color: "var(--ink-primary)",
                    }}
                  >
                    {desc.label}
                  </div>
                  <div className="desk-meta">{desc.hint}</div>
                </div>

                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    paddingLeft: 10,
                    borderLeft: "2px solid var(--border-subtle)",
                  }}
                >
                  <span
                    style={{
                      fontSize: 11,
                      fontWeight: 600,
                      textTransform: "uppercase",
                      letterSpacing: "0.05em",
                      color: "var(--ink-secondary)",
                    }}
                  >
                    Primary
                  </span>
                  {renderSlotControls(
                    desc.action,
                    `Record shortcut for ${desc.label}`,
                    false
                  )}
                </div>

                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    paddingLeft: 10,
                    borderLeft: "2px solid var(--border-subtle)",
                  }}
                >
                  <span
                    style={{
                      fontSize: 11,
                      fontWeight: 600,
                      textTransform: "uppercase",
                      letterSpacing: "0.05em",
                      color: "var(--ink-secondary)",
                    }}
                  >
                    Secondary
                  </span>
                  {renderSlotControls(
                    desc.secondaryAction,
                    `Record secondary shortcut for ${desc.label}`,
                    true
                  )}
                </div>
              </div>
            );
          }

          return (
            <div
              key={desc.action}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                padding: "9px 11px",
                borderBottom,
                backgroundColor: isRecordingRow
                  ? "var(--accent-soft)"
                  : isConflictingRow
                    ? "var(--bg-active)"
                    : "transparent",
                borderRadius: 0,
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div
                  style={{
                    fontSize: 13,
                    fontWeight: 600,
                    color: "var(--ink-primary)",
                  }}
                >
                  {desc.label}
                </div>
                <div className="desk-meta">{desc.hint}</div>
              </div>

              {renderSlotControls(
                desc.action,
                `Record shortcut for ${desc.label}`,
                false
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
